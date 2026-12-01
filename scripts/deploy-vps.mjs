// Ships a release to the VPS (own-postgres phase 5): `npm run deploy:vps`. Run by the user only, from a clean `main`.
// Steps (scripts/lib/vps-deploy.mjs deploySteps; the runbook docs/ops/vps.md):
//  1. refuse a dirty tree, or a branch other than main without --allow-branch;
//  2. npm run build;
//  3. read the kp_prod ledger (kp_meta.migration) through the tunnel and refuse unless every db/migrations file is
//     applied with a matching checksum (the migration reaches the database BEFORE the code that reads it);
//  4. rsync dist/ to /srv/kolacja/releases/<git sha>/;
//  5. switch /srv/kolacja/current atomically (ln -sfn to a temp name, then mv -T);
//  6. sudo systemctl restart kolacja.service;
//  7. health: curl http://127.0.0.1:4321/ on the server;
//  8. the retention self-check: sudo systemctl start kolacja-retention-dryrun.service (must succeed; the token never
//     leaves the VPS);
//  9. VPS_PUBLIC_URL (optional) answers 200 over https;
// 10. keep the newest 5 releases (never the current one).
// --rollback points current at the previous release and restarts. --dry-run prints the steps with the resolved values
// and does nothing else: no build, no ssh, no database.
//
// Config: .env.vps (gitignored; package.json loads it with --env-file-if-exists): VPS_SSH (the ssh alias),
// MIGRATION_DATABASE_URL (kp_owner through the 55433 tunnel, no password in it: PGPASSWORD) and optional
// VPS_PUBLIC_URL. Nothing secret is printed: the database shows as user@host:port/db; a failed database read prints
// the error's message only, never its detail.
//
// Usage: npm run deploy:vps -- [--dry-run] [--rollback] [--allow-branch]

/* global AbortSignal -- Node's global (the public URL check must not hang the deploy) */

import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareWithLedger, isLocalDatabaseName, orderMigrationFiles, sha256 } from "./lib/migrations.mjs";
import {
  CURRENT_LINK,
  DeployError,
  deploySteps,
  formatStep,
  gitRefusals,
  isReleaseName,
  LIST_RELEASES_COMMAND,
  ledgerVerdict,
  parseDeployArgs,
  parseReleaseListing,
  previousRelease,
  pruneCommand,
  pruneList,
  rollbackSteps,
  SUDO_COMMANDS,
  sshArgv,
  switchCommand,
  validateVpsEnv,
} from "./lib/vps-deploy.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(ROOT);
const MIGRATIONS_DIR = path.join(ROOT, "db", "migrations");

function fail(message) {
  console.error(`\nBŁĄD: ${message}`);
  process.exit(1);
}

let options;
try {
  options = parseDeployArgs(process.argv.slice(2));
} catch (error) {
  fail(error instanceof DeployError ? error.message : String(error));
}

const validated = validateVpsEnv(process.env, { rollback: options.rollback });
if (!validated.ok) {
  fail(`konfiguracja (.env.vps):\n- ${validated.errors.join("\n- ")}`);
}
const { config } = validated;

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

// Runs a local command with an argv array (no shell); exits on failure.
function run(argv, failure) {
  const result = spawnSync(argv[0], argv.slice(1), { stdio: "inherit" });
  if (result.status !== 0) {
    fail(failure);
  }
}

function runRemote(remote, failure) {
  run(sshArgv(config.ssh, remote), failure);
}

function readRemote(remote, failure) {
  const argv = sshArgv(config.ssh, remote);
  try {
    return execFileSync(argv[0], argv.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  } catch {
    return fail(failure);
  }
}

const ROLLBACK_HINT = "Poprzednie wydanie przywrócisz: npm run deploy:vps -- --rollback";

// --- Rollback ---------------------------------------------------------------------------------------------------
if (options.rollback) {
  console.log(`Serwer: ${config.ssh} · tryb: wycofanie${options.dryRun ? " (próba, nic się nie zmienia)" : ""}`);
  const steps = rollbackSteps(config);
  if (options.dryRun) {
    steps.forEach((step, index) => console.log(formatStep(step, index, config.ssh)));
    process.exit(0);
  }
  const { releases, current } = parseReleaseListing(readRemote(LIST_RELEASES_COMMAND, "nie udało się odczytać wydań."));
  const target = previousRelease(releases, current);
  if (!target) {
    fail(`brak wcześniejszego wydania niż bieżące (${current ?? "brak current"}) w ${CURRENT_LINK}.`);
  }
  console.log(`Bieżące: ${current} → poprzednie: ${target}`);
  runRemote(switchCommand(target), "przełączenie current nie powiodło się.");
  runRemote(`sudo -n ${SUDO_COMMANDS.restart}`, "restart usługi nie powiódł się (journalctl --namespace=kolacja).");
  runRemote(steps[3].remote, "aplikacja nie odpowiada na 127.0.0.1:4321 (journalctl --namespace=kolacja).");
  console.log(`\nOK: wycofano do ${target}.`);
  process.exit(0);
}

// --- Deploy -----------------------------------------------------------------------------------------------------
let branch = "?";
let release = null;
let dirty = true;
try {
  branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  release = git(["rev-parse", "HEAD"]);
  dirty = git(["status", "--porcelain"]) !== "";
} catch {
  if (!options.dryRun) fail("nie udało się odczytać stanu gita.");
}
const refusals = gitRefusals({ branch, dirty, allowBranch: options.allowBranch });
if (!isReleaseName(release)) {
  if (!options.dryRun) fail("HEAD nie jest zwykłym commitem (sha).");
  release = "0".repeat(40);
}

const steps = deploySteps(config, release);
console.log(
  `Serwer: ${config.ssh} · wydanie: ${release} (gałąź ${branch}) · baza: ${config.migrationTarget ?? "?"}` +
    (config.publicUrl ? ` · publiczny: ${config.publicUrl}` : ""),
);

if (options.dryRun) {
  console.log("Próba (--dry-run): bez budowania, ssh i bazy. Kroki:\n");
  steps.forEach((step, index) => console.log(formatStep(step, index, config.ssh)));
  if (refusals.length > 0) {
    console.log(`\nUwaga — prawdziwe uruchomienie odmówiłoby:\n- ${refusals.join("\n- ")}`);
  }
  process.exit(0);
}

// 1. git
if (refusals.length > 0) {
  fail(`odmowa:\n- ${refusals.join("\n- ")}`);
}

// 2. build
console.log(`\n${formatStep(steps[1], 1, config.ssh)}`);
run(steps[1].argv, "budowanie nie powiodło się.");

// 3. ledger (read-only)
console.log(`\n${formatStep(steps[2], 2, config.ssh)}`);
const files = orderMigrationFiles(readdirSync(MIGRATIONS_DIR)).map((migration) => ({
  ...migration,
  sha256: sha256(readFileSync(path.join(MIGRATIONS_DIR, migration.file))),
}));
const { createPgClient } = await import("../src/lib/postgres-client.ts");
const sql = createPgClient(config.migrationUrl, { max: 1 });
let verdict;
try {
  const [{ database }] = await sql`select current_database() as database`;
  if (isLocalDatabaseName(database)) {
    throw new DeployError(`baza ${database} jest lokalna (_local): MIGRATION_DATABASE_URL ma prowadzić do kp_prod.`);
  }
  const [{ exists }] = await sql`select to_regclass('kp_meta.migration') is not null as exists`;
  if (!exists) {
    throw new DeployError(
      `w bazie ${database} nie ma rejestru kp_meta.migration: najpierw npm run db:migrate -- --remote.`,
    );
  }
  const rows = await sql`select version, name, sha256 from kp_meta.migration order by version`;
  verdict = ledgerVerdict(compareWithLedger(files, rows));
} catch (error) {
  await sql.end({ timeout: 5 }).catch(() => undefined);
  fail(
    error instanceof DeployError
      ? error.message
      : `odczyt rejestru migracji nie powiódł się: ${error instanceof Error ? error.message : String(error)}`,
  );
}
await sql.end({ timeout: 5 });
if (!verdict.ok) {
  fail(`baza niezgodna z db/migrations/ — najpierw npm run db:migrate -- --remote:\n  ${verdict.lines.join("\n  ")}`);
}
console.log(`   zgodne: ${String(files.length)} z ${String(files.length)}`);

// 4–8. rsync, switch, restart, health, retention self-check
const failures = {
  rsync: "kopiowanie na serwer nie powiodło się (current bez zmian).",
  switch: "przełączenie current nie powiodło się.",
  restart: `restart usługi nie powiódł się (journalctl --namespace=kolacja). ${ROLLBACK_HINT}`,
  health: `aplikacja nie odpowiada na 127.0.0.1:4321 (journalctl --namespace=kolacja). ${ROLLBACK_HINT}`,
  retention:
    "sprawdzenie sprzątania danych gości nie powiodło się " +
    `(journalctl --namespace=kolacja -u kolacja-retention-dryrun). ${ROLLBACK_HINT}`,
};
for (const step of steps.slice(3, 8)) {
  console.log(`\n${formatStep(step, steps.indexOf(step), config.ssh)}`);
  if (step.argv) {
    run(step.argv, failures[step.id]);
  } else {
    runRemote(step.remote, failures[step.id]);
  }
}

// 9. public URL
console.log(`\n${formatStep(steps[8], 8, config.ssh)}`);
if (config.publicUrl) {
  let status;
  try {
    status = (await fetch(config.publicUrl, { redirect: "manual", signal: AbortSignal.timeout(15_000) })).status;
  } catch {
    status = 0;
  }
  if (status !== 200) {
    fail(
      `${config.publicUrl} odpowiedział ${status === 0 ? "błędem sieci" : String(status)} zamiast 200 (proxy, DNS?).`,
    );
  }
}

// 10. prune
console.log(`\n${formatStep(steps[9], 9, config.ssh)}`);
const listing = parseReleaseListing(readRemote(LIST_RELEASES_COMMAND, "nie udało się odczytać wydań."));
const doomed = pruneList(listing.releases, listing.current);
const prune = pruneCommand(doomed);
if (prune) {
  runRemote(prune, "usuwanie starych wydań nie powiodło się (wdrożenie jest już aktywne).");
}
console.log(`   usunięte: ${String(doomed.length)}`);

console.log(`\nOK: wdrożono ${release}.`);
