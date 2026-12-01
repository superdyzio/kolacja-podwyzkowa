// The pure parts of `npm run deploy:vps` (scripts/deploy-vps.mjs, own-postgres phase 5), unit-tested in
// tests/scripts/vps-deploy.test.ts: arguments, the .env.vps validation, the step list (local argv arrays and the remote
// commands ssh runs), the release order for --rollback and the prune list. No network, no files, no database here.
//
// ssh hands its remote command to the VPS's shell, so a remote command is built ONLY from the constants below and two
// validated values: the release name (a 40-hex git sha) and nothing else. VPS_SSH (the alias) goes into argv arrays
// only, and must not start with "-" (it would be read as an ssh option).

import { URL } from "node:url";
import { parseArgs } from "node:util";
import { describeTarget, MigrationError, migrationProblems } from "./migrations.mjs";

export class DeployError extends Error {}

// Where the app lives on the VPS (launch-checklist.md section 3; the runbook docs/ops/vps.md).
export const APP_ROOT = "/srv/kolacja";
export const RELEASES_DIR = `${APP_ROOT}/releases`;
export const CURRENT_LINK = `${APP_ROOT}/current`;
export const APP_PORT = 4321;
export const HEALTH_URL = `http://127.0.0.1:${String(APP_PORT)}/`;
export const KEEP_RELEASES = 5;
export const MAIN_BRANCH = "main";
export const APP_SERVICE = "kolacja.service";
export const RETENTION_DRYRUN_SERVICE = "kolacja-retention-dryrun.service";

// Exactly the commands ops/vps/sudoers-kolacja allows the deploy login (the test compares them with the file).
export const SUDO_COMMANDS = Object.freeze({
  restart: `/usr/bin/systemctl restart ${APP_SERVICE}`,
  retentionCheck: `/usr/bin/systemctl start ${RETENTION_DRYRUN_SERVICE}`,
});

const SSH_ALIAS = /^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/;
const RELEASE_NAME = /^[0-9a-f]{40}$/;
const TUNNEL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const USAGE =
  "Użycie: npm run deploy:vps -- [--dry-run] [--rollback] [--allow-branch]\n" +
  "  --dry-run       tylko wypisuje kroki (bez budowania, ssh i bazy)\n" +
  "  --rollback      przełącza current na poprzednie wydanie i restartuje usługę\n" +
  `  --allow-branch  pozwala wdrożyć gałąź inną niż ${MAIN_BRANCH}`;

/**
 * @param {string[]} argv the arguments after the script name
 * @returns {{ dryRun: boolean, rollback: boolean, allowBranch: boolean }}
 */
export function parseDeployArgs(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        "dry-run": { type: "boolean" },
        rollback: { type: "boolean" },
        "allow-branch": { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    throw new DeployError(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  }
  return {
    dryRun: values["dry-run"] === true,
    rollback: values.rollback === true,
    allowBranch: values["allow-branch"] === true,
  };
}

/** @param {unknown} name */
export function isReleaseName(name) {
  return typeof name === "string" && RELEASE_NAME.test(name);
}

/**
 * The deploy's config from the environment (`--env-file-if-exists=.env.vps`). MIGRATION_DATABASE_URL is needed for a
 * deploy, not for --rollback; it must go through the tunnel (127.0.0.1) and carry no password (PGPASSWORD instead).
 * Error messages never contain a value that could be secret.
 * @param {Record<string, string | undefined>} env
 * @param {{ rollback?: boolean }} [options]
 * @returns {{ ok: true, config: { ssh: string, migrationUrl: string | null, migrationTarget: string | null, publicUrl: string | null } } | { ok: false, errors: string[] }}
 */
export function validateVpsEnv(env, { rollback = false } = {}) {
  const errors = [];
  const ssh = (env.VPS_SSH ?? "").trim();
  if (!ssh) {
    errors.push("Brak VPS_SSH (alias ssh serwera, np. z ~/.ssh/config) w .env.vps.");
  } else if (!SSH_ALIAS.test(ssh)) {
    errors.push("VPS_SSH może zawierać tylko litery, cyfry i . _ - @ i nie może zaczynać się od „-”.");
  }

  let migrationUrl = null;
  let migrationTarget = null;
  const rawUrl = (env.MIGRATION_DATABASE_URL ?? "").trim();
  if (!rawUrl) {
    if (!rollback) {
      errors.push(
        "Brak MIGRATION_DATABASE_URL (kp_owner przez tunel, np. postgres://kp_owner@127.0.0.1:55433/kp_prod).",
      );
    }
  } else {
    try {
      migrationTarget = describeTarget(rawUrl);
      const parsed = new URL(rawUrl);
      if (parsed.password) {
        errors.push("MIGRATION_DATABASE_URL zawiera hasło: usuń je z adresu i podaj przez PGPASSWORD (read -rs).");
      }
      if (!TUNNEL_HOSTS.has(parsed.hostname)) {
        errors.push("MIGRATION_DATABASE_URL musi prowadzić przez tunel ssh (host 127.0.0.1 lub localhost).");
      }
      migrationUrl = rawUrl;
    } catch (error) {
      errors.push(error instanceof MigrationError ? `MIGRATION_DATABASE_URL: ${error.message}` : String(error));
    }
  }

  let publicUrl = null;
  const rawPublic = (env.VPS_PUBLIC_URL ?? "").trim();
  if (rawPublic) {
    let parsed = null;
    try {
      parsed = new URL(rawPublic);
    } catch {
      // reported below
    }
    if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) {
      errors.push("VPS_PUBLIC_URL musi być adresem https:// bez loginu i hasła (albo pusty).");
    } else {
      publicUrl = parsed.href;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, config: { ssh, migrationUrl, migrationTarget, publicUrl } };
}

/**
 * Why a real run must not start from this checkout (empty = it may).
 * @param {{ branch: string, dirty: boolean, allowBranch: boolean }} git
 * @returns {string[]}
 */
export function gitRefusals({ branch, dirty, allowBranch }) {
  const refusals = [];
  if (dirty) {
    refusals.push("Drzewo robocze ma niezatwierdzone zmiany (git status): wdrażane jest tylko to, co zatwierdzone.");
  }
  if (branch !== MAIN_BRANCH && !allowBranch) {
    refusals.push(`Gałąź ${branch}, nie ${MAIN_BRANCH}: dodaj --allow-branch, jeśli naprawdę chcesz ją wdrożyć.`);
  }
  return refusals;
}

/**
 * The ssh argv for one remote command (BatchMode: never a password prompt in the middle of a deploy).
 * @param {string} ssh the validated alias
 * @param {string} remote
 * @returns {string[]}
 */
export function sshArgv(ssh, remote) {
  return ["ssh", "-o", "BatchMode=yes", ssh, remote];
}

/** @param {string} release */
function releaseDir(release) {
  if (!isReleaseName(release)) {
    throw new DeployError(`Nieprawidłowa nazwa wydania: ${String(release).slice(0, 60)}`);
  }
  return `${RELEASES_DIR}/${release}`;
}

/**
 * The atomic switch of `current` (a new link under a temp name, then rename over the old one).
 * @param {string} release
 */
export function switchCommand(release) {
  const dir = releaseDir(release);
  return `ln -sfn ${dir} ${CURRENT_LINK}.tmp && mv -T ${CURRENT_LINK}.tmp ${CURRENT_LINK}`;
}

// One line per release, newest first (the deploy touches the release dir, so mtime = when it was deployed), then the
// current target on a line starting with "current ".
export const LIST_RELEASES_COMMAND = `ls -1t ${RELEASES_DIR} && echo "current $(readlink ${CURRENT_LINK} || true)"`;

/**
 * Parses LIST_RELEASES_COMMAND's output: releases newest first (only valid names) and the current one (or null).
 * @param {string} output
 * @returns {{ releases: string[], current: string | null }}
 */
export function parseReleaseListing(output) {
  const releases = [];
  let current = null;
  for (const line of output.split("\n").map((text) => text.trim())) {
    if (line.startsWith("current ")) {
      const target = line.slice("current ".length).replace(/\/+$/, "");
      const name = target.startsWith(`${RELEASES_DIR}/`) ? target.slice(RELEASES_DIR.length + 1) : null;
      current = isReleaseName(name) ? name : null;
    } else if (isReleaseName(line)) {
      releases.push(line);
    }
  }
  return { releases, current };
}

/**
 * The release --rollback switches to: the next older one after the current release (the rolled-back-to release is not
 * touched, so a second --rollback goes one further back). Null when there is none.
 * @param {string[]} releasesNewestFirst
 * @param {string | null} current
 * @returns {string | null}
 */
export function previousRelease(releasesNewestFirst, current) {
  if (current === null) {
    return null;
  }
  const index = releasesNewestFirst.indexOf(current);
  return index === -1 ? null : (releasesNewestFirst[index + 1] ?? null);
}

/**
 * The releases to delete: all but the newest `keep`, and never the current one (after a rollback it can be older).
 * @param {string[]} releasesNewestFirst
 * @param {string | null} current
 * @param {number} [keep]
 * @returns {string[]}
 */
export function pruneList(releasesNewestFirst, current, keep = KEEP_RELEASES) {
  return releasesNewestFirst.slice(keep).filter((release) => release !== current && isReleaseName(release));
}

/**
 * @param {string[]} releases validated names only
 * @returns {string | null} the remote rm, or null when nothing goes
 */
export function pruneCommand(releases) {
  if (releases.length === 0) {
    return null;
  }
  return `rm -rf -- ${releases.map((release) => releaseDir(release)).join(" ")}`;
}

/**
 * @typedef {{ id: string, title: string, argv?: string[], remote?: string, note?: string }} DeployStep
 */

/**
 * The deploy's steps in order (plan.md phase 5). `argv` = a local command; `remote` = a command over ssh.
 * @param {{ ssh: string, migrationTarget: string | null, publicUrl: string | null }} config
 * @param {string} release the git sha being deployed
 * @returns {DeployStep[]}
 */
export function deploySteps(config, release) {
  const dir = releaseDir(release);
  return [
    { id: "git", title: `Sprawdzenie gita: czyste drzewo, gałąź ${MAIN_BRANCH} (lub --allow-branch)` },
    { id: "build", title: "Budowanie", argv: ["npm", "run", "build"] },
    {
      id: "ledger",
      title: "Rejestr migracji: każdy plik db/migrations zastosowany, sumy sha256 zgodne",
      note: `baza ${config.migrationTarget ?? "?"} (tylko odczyt kp_meta.migration)`,
    },
    {
      id: "rsync",
      title: `Kopiowanie dist/ do ${dir}/`,
      argv: ["rsync", "-a", "--delete", "-e", "ssh -o BatchMode=yes", "dist/", `${config.ssh}:${dir}/`],
    },
    {
      id: "switch",
      title: `Przełączenie ${CURRENT_LINK} (atomowo)`,
      remote: `chmod -R go+rX,go-w ${dir} && touch ${dir} && ${switchCommand(release)}`,
    },
    { id: "restart", title: `Restart ${APP_SERVICE}`, remote: `sudo -n ${SUDO_COMMANDS.restart}` },
    {
      id: "health",
      title: `Zdrowie: ${HEALTH_URL} na serwerze`,
      remote: `curl -fsS -o /dev/null --retry 15 --retry-connrefused --retry-delay 1 --max-time 10 ${HEALTH_URL}`,
    },
    {
      id: "retention",
      title: "Sprawdzenie sprzątania danych gości (dryRun, nic nie usuwa; token nie opuszcza serwera)",
      remote: `sudo -n ${SUDO_COMMANDS.retentionCheck}`,
    },
    config.publicUrl
      ? { id: "public", title: `Adres publiczny: ${config.publicUrl} odpowiada 200` }
      : { id: "public", title: "Adres publiczny: pominięty (brak VPS_PUBLIC_URL)" },
    {
      id: "prune",
      title: `Sprzątanie wydań: zostaje ${String(KEEP_RELEASES)} najnowszych i bieżące`,
      remote: LIST_RELEASES_COMMAND,
      note: "potem rm -rf starszych (nazwy sprawdzone: 40 znaków hex)",
    },
  ];
}

/**
 * --rollback's steps (the target release is known only after the listing).
 * @param {{ ssh: string }} _config
 * @returns {DeployStep[]}
 */
export function rollbackSteps(_config) {
  return [
    { id: "list", title: "Lista wydań i bieżące", remote: LIST_RELEASES_COMMAND },
    {
      id: "switch",
      title: `Przełączenie ${CURRENT_LINK} na poprzednie wydanie (atomowo)`,
      remote: switchCommand("0".repeat(40)).replaceAll("0".repeat(40), "<poprzednie>"),
    },
    { id: "restart", title: `Restart ${APP_SERVICE}`, remote: `sudo -n ${SUDO_COMMANDS.restart}` },
    {
      id: "health",
      title: `Zdrowie: ${HEALTH_URL} na serwerze`,
      remote: `curl -fsS -o /dev/null --retry 15 --retry-connrefused --retry-delay 1 --max-time 10 ${HEALTH_URL}`,
    },
  ];
}

/**
 * One step as printed by --dry-run and before each real step.
 * @param {DeployStep} step
 * @param {number} index
 * @param {string} ssh
 * @returns {string}
 */
export function formatStep(step, index, ssh) {
  const lines = [`${String(index + 1).padStart(2)}. ${step.title}`];
  if (step.argv) {
    lines.push(`      $ ${step.argv.map(quoteArg).join(" ")}`);
  }
  if (step.remote) {
    lines.push(`      $ ${sshArgv(ssh, step.remote).map(quoteArg).join(" ")}`);
  }
  if (step.note) {
    lines.push(`      (${step.note})`);
  }
  return lines.join("\n");
}

/** @param {string} arg */
function quoteArg(arg) {
  return /^[A-Za-z0-9_./:@=,+-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}

/**
 * The ledger verdict of the deploy: ok only when every file is applied with its checksum and nothing else is off.
 * @param {import("./migrations.mjs").LedgerState} state
 * @returns {{ ok: boolean, lines: string[] }}
 */
export function ledgerVerdict(state) {
  const lines = state.pending.map((file) => `oczekuje: ${file.file}`);
  for (const problem of migrationProblems(state)) {
    lines.push(`NIEZGODNE: ${problem}`);
  }
  return { ok: lines.length === 0, lines };
}
