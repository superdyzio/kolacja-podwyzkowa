// Applies the pending migrations of db/migrations/ in version order (own-postgres): `npm run db:migrate`. With --status
// it only compares them with the database (`npm run db:status`, exit 1 when out of sync). Connects with
// MIGRATION_DATABASE_URL as kp_owner, the owner of the schema (the app's kp_app cannot create anything); a URL without
// a password takes it from PGPASSWORD.
//
// The ledger kp_meta.migration (version, name, sha256 of the file, applied_at) is created on the first run and is
// readable by kp_app. A run:
// - prints the target (user@host:port/db, never the password) and current_database() before anything else;
// - changes a database whose name does not end in _local only with --remote;
// - holds pg_advisory_lock for the whole run, so two runs never overlap;
// - refuses, applying nothing, when a ledger row's file is gone, a file changed after it was applied (checksum), or a
//   pending file sorts before the newest applied one;
// - runs each pending file in its own transaction together with its ledger row, and stops at the first error.
// --dry-run (and --status) only read: they list what is pending and never create the ledger.
//
// Usage: npm run db:migrate -- [--dry-run] [--remote]
//        npm run db:status
// (package.json runs it with --experimental-strip-types: the client comes from src/lib/postgres-client.ts.)

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { parseArgs } from "node:util";
import { createPgClient } from "../src/lib/postgres-client.ts";
import {
  compareWithLedger,
  describeTarget,
  isInSync,
  MigrationError,
  migrationProblems,
  orderMigrationFiles,
  remoteRefusal,
  sha256,
} from "./lib/migrations.mjs";

const USAGE = "Użycie: npm run db:migrate -- [--dry-run] [--remote]  |  npm run db:status";
const MIGRATIONS_DIR = fileURLToPath(new URL("../db/migrations/", import.meta.url));
// The session-level advisory lock of a run ("kp_mig" in ASCII).
const LOCK_KEY = 0x6b705f6d6967;

function fail(message) {
  console.error(message);
  process.exit(1);
}

let options;
try {
  ({ values: options } = parseArgs({
    options: {
      "dry-run": { type: "boolean" },
      remote: { type: "boolean" },
      status: { type: "boolean" },
    },
    strict: true,
  }));
} catch (error) {
  fail(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
}

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  fail("Ustaw MIGRATION_DATABASE_URL (rola kp_owner; lokalnie zrobi to npm run db:setup, zob. jego nagłówek).");
}

let target;
let files;
try {
  target = describeTarget(url);
  files = orderMigrationFiles(readdirSync(MIGRATIONS_DIR)).map((migration) => {
    const bytes = readFileSync(`${MIGRATIONS_DIR}${migration.file}`);
    return { ...migration, sha256: sha256(bytes), text: bytes.toString("utf8") };
  });
} catch (error) {
  fail(error instanceof MigrationError ? error.message : String(error));
}

async function readLedger(sql) {
  const [{ exists }] = await sql`select to_regclass('kp_meta.migration') is not null as exists`;
  if (!exists) {
    return [];
  }
  return sql`select version, name, sha256 from kp_meta.migration order by version`;
}

function printState(state) {
  console.log(
    `Pliki migracji: ${files.length}. Zastosowane: ${state.applied.length} · oczekujące: ${state.pending.length} · ` +
      `niezgodne: ${state.mismatched.length + state.missing.length + state.outOfOrder.length}`,
  );
  for (const file of state.pending) {
    console.log(`  oczekuje: ${file.file}`);
  }
  for (const problem of migrationProblems(state)) {
    console.log(`  NIEZGODNE: ${problem}`);
  }
}

// Where a failed statement starts in the file (the server's error position counts characters of the whole file).
function errorLine(text, position) {
  const offset = Number(position);
  return Number.isInteger(offset) && offset > 0 ? text.slice(0, offset - 1).split("\n").length : null;
}

function printFailure(error, migration) {
  const pgError = /** @type {{ code?: string, detail?: string, hint?: string, where?: string, position?: string }} */ (
    error
  );
  const line = migration ? errorLine(migration.text, pgError.position) : null;
  console.error(`Błąd${pgError.code ? ` ${pgError.code}` : ""}: ${error instanceof Error ? error.message : error}`);
  if (line !== null) console.error(`  w linii ${line} pliku ${migration.file}`);
  if (pgError.detail) console.error(`  szczegóły: ${pgError.detail}`);
  if (pgError.hint) console.error(`  wskazówka: ${pgError.hint}`);
  if (pgError.where) console.error(`  miejsce: ${pgError.where}`);
}

async function status(sql) {
  const state = compareWithLedger(files, await readLedger(sql));
  printState(state);
  const inSync = isInSync(state);
  console.log(inSync ? "Baza zgodna z db/migrations/." : "Baza NIEZGODNA z db/migrations/.");
  return inSync ? 0 : 1;
}

async function dryRun(sql, database) {
  const state = compareWithLedger(files, await readLedger(sql));
  printState(state);
  const problems = migrationProblems(state);
  if (problems.length > 0) {
    console.log("Próba: npm run db:migrate odmówiłby (powody wyżej) i niczego nie zastosował.");
  } else if (state.pending.length === 0) {
    console.log("Próba: nic do zastosowania.");
  } else {
    console.log(`Próba: npm run db:migrate zastosowałby oczekujące (${state.pending.length}) w kolejności jak wyżej.`);
  }
  const refusal = remoteRefusal(database, options.remote === true);
  if (refusal) {
    console.log(`Uwaga: ${refusal}`);
  }
  return 0;
}

async function migrate(sql, database) {
  const refusal = remoteRefusal(database, options.remote === true);
  if (refusal) {
    console.error(refusal);
    return 1;
  }
  const [{ schema }] = await sql`select to_regnamespace('kp_meta') is not null as schema`;
  if (!schema) {
    console.error(`Brak schematu kp_meta w bazie ${database}: najpierw db/provision.sql (zob. jego nagłówek).`);
    return 1;
  }

  const [{ locked }] = await sql`select pg_try_advisory_lock(${LOCK_KEY}) as locked`;
  if (!locked) {
    console.log("Czekam na blokadę: w tej bazie trwa inne npm run db:migrate…");
    await sql`select pg_advisory_lock(${LOCK_KEY})`;
  }
  try {
    await sql`
      create table if not exists kp_meta.migration (
        version text primary key,
        name text not null,
        sha256 text not null,
        applied_at timestamptz not null default now()
      )
    `;
    await sql`grant select on kp_meta.migration to kp_app`;

    const state = compareWithLedger(files, await readLedger(sql));
    const problems = migrationProblems(state);
    if (problems.length > 0) {
      printState(state);
      console.error(
        "Odmowa: niczego nie zastosowano. Pliku po zastosowaniu się nie zmienia — nowa zmiana to nowa migracja.",
      );
      return 1;
    }
    if (state.pending.length === 0) {
      console.log(`Nic do zastosowania (w bazie: ${state.applied.length}).`);
      return 0;
    }

    console.log(`Do zastosowania: ${state.pending.length} (już w bazie: ${state.applied.length}).`);
    let done = 0;
    for (const migration of state.pending) {
      const started = Date.now();
      try {
        await sql.begin(async (tx) => {
          // One simple-protocol query with the whole file (plain SQL with $$ bodies), in this transaction.
          await tx.unsafe(migration.text);
          await tx`
            insert into kp_meta.migration (version, name, sha256)
            values (${migration.version}, ${migration.name}, ${migration.sha256})
          `;
        });
      } catch (error) {
        console.error(`  ✗ ${migration.file}`);
        printFailure(error, migration);
        console.error(
          `Zatrzymano: zastosowano ${done} z ${state.pending.length}; ${migration.file} wycofana w całości, dalsze pominięte.`,
        );
        return 1;
      }
      done++;
      console.log(`  ✓ ${migration.file} (${Date.now() - started} ms)`);
    }
    console.log(`Zastosowano: ${done}.`);
    return 0;
  } finally {
    await sql`select pg_advisory_unlock(${LOCK_KEY})`.catch(() => undefined);
  }
}

console.log(`Baza: ${target}`);
// One connection: the advisory lock belongs to the session, so the lock, every transaction and the unlock share it.
const sql = createPgClient(url, { max: 1 });
let exitCode;
try {
  const [{ database, user }] = await sql`select current_database() as database, current_user as user`;
  console.log(`current_database() = ${database} (rola ${user})`);
  if (options.status) {
    exitCode = await status(sql);
  } else if (options["dry-run"]) {
    exitCode = await dryRun(sql, database);
  } else {
    exitCode = await migrate(sql, database);
  }
} catch (error) {
  printFailure(error, null);
  exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
process.exit(exitCode);
