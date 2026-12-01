// Migration files and the ledger (own-postgres): the pure parts of `npm run db:migrate` and `npm run db:status`
// (scripts/migrate.mjs), unit-tested in tests/scripts/migrations.test.ts. No database and no file access here.
//
// A migration is db/migrations/<14-digit version>_<name>.sql; the version orders the files. The ledger
// (kp_meta.migration) keeps one row per applied file: version, name and the sha256 of the file's bytes.

import { createHash } from "node:crypto";
import { URL } from "node:url";

export const MIGRATION_FILE = /^(\d{14})_([a-z0-9_]+)\.sql$/;

// Only a database whose name ends in this may change without --remote (the name is read from the server after
// connecting, so the rule holds through an SSH tunnel and for a production database on 127.0.0.1).
export const LOCAL_DATABASE_SUFFIX = "_local";

/**
 * The one "local database" rule of the scripts (db:migrate, and openDb in scripts/lib/platform.mjs): the name the
 * server reports (current_database()) ends in _local. Never the host: a tunnel to production listens on 127.0.0.1 too.
 * @param {unknown} databaseName current_database() of the connection
 * @returns {boolean}
 */
export function isLocalDatabaseName(databaseName) {
  return typeof databaseName === "string" && databaseName.endsWith(LOCAL_DATABASE_SUFFIX);
}

export class MigrationError extends Error {}

/**
 * The migrations of a directory listing, in apply order. Other files are ignored; a `.sql` file whose name does not
 * follow `<14-digit version>_<name>.sql`, or two files with one version, throw.
 * @param {string[]} fileNames
 * @returns {{ version: string, name: string, file: string }[]}
 */
export function orderMigrationFiles(fileNames) {
  const migrations = [];
  for (const file of fileNames) {
    if (!file.endsWith(".sql")) {
      continue;
    }
    const match = MIGRATION_FILE.exec(file);
    if (!match) {
      throw new MigrationError(`Nazwa pliku migracji nie pasuje do <14 cyfr>_<nazwa>.sql: ${file}`);
    }
    migrations.push({ version: match[1], name: match[2], file });
  }
  migrations.sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
  for (let i = 1; i < migrations.length; i++) {
    if (migrations[i].version === migrations[i - 1].version) {
      throw new MigrationError(
        `Dwa pliki migracji z tą samą wersją ${migrations[i].version}: ${migrations[i - 1].file}, ${migrations[i].file}`,
      );
    }
  }
  return migrations;
}

/**
 * Hex sha256 of a file's bytes (the ledger's checksum).
 * @param {string | Uint8Array} content
 * @returns {string}
 */
export function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * @typedef {{ version: string, name: string, file: string, sha256: string }} MigrationFile
 * @typedef {{ version: string, name: string, sha256: string }} LedgerRow
 * @typedef {{
 *   applied: MigrationFile[],
 *   pending: MigrationFile[],
 *   mismatched: { file: MigrationFile, row: LedgerRow }[],
 *   missing: LedgerRow[],
 *   outOfOrder: MigrationFile[],
 *   newestApplied: string | null,
 * }} LedgerState
 */

/**
 * Compares the files (in apply order) with the ledger rows:
 * - applied: in the ledger with the same name and checksum;
 * - mismatched: in the ledger, but the file's checksum or name differs (the file changed after it was applied);
 * - missing: a ledger row whose version no file has;
 * - pending: the files the ledger does not have, in apply order;
 * - outOfOrder: the pending files that sort before the newest version in the ledger (applying them now would run them
 *   after a newer migration, unlike everywhere else).
 * @param {MigrationFile[]} files
 * @param {LedgerRow[]} rows
 * @returns {LedgerState}
 */
export function compareWithLedger(files, rows) {
  const byVersion = new Map(rows.map((row) => [row.version, row]));
  const fileVersions = new Set(files.map((file) => file.version));
  const newestApplied = rows.reduce(
    (newest, row) => (newest === null || row.version > newest ? row.version : newest),
    /** @type {string | null} */ (null),
  );

  /** @type {LedgerState} */
  const state = { applied: [], pending: [], mismatched: [], missing: [], outOfOrder: [], newestApplied };
  for (const file of files) {
    const row = byVersion.get(file.version);
    if (!row) {
      state.pending.push(file);
      if (newestApplied !== null && file.version < newestApplied) {
        state.outOfOrder.push(file);
      }
    } else if (row.sha256 !== file.sha256 || row.name !== file.name) {
      state.mismatched.push({ file, row });
    } else {
      state.applied.push(file);
    }
  }
  state.missing = rows
    .filter((row) => !fileVersions.has(row.version))
    .sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
  return state;
}

/**
 * Why nothing may be applied: one message per problem (empty = the pending files may run).
 * @param {LedgerState} state
 * @returns {string[]}
 */
export function migrationProblems(state) {
  const problems = [];
  for (const row of state.missing) {
    problems.push(`Brak pliku migracji zapisanej w bazie: ${row.version}_${row.name}.sql`);
  }
  for (const { file, row } of state.mismatched) {
    problems.push(
      row.name === file.name
        ? `Plik zmieniony po zastosowaniu (inna suma sha256): ${file.file}`
        : `Plik o wersji ${file.version} nazywa się inaczej niż w bazie (${row.version}_${row.name}.sql): ${file.file}`,
    );
  }
  for (const file of state.outOfOrder) {
    problems.push(
      `Oczekująca migracja starsza niż najnowsza zastosowana (${state.newestApplied ?? "?"}): ${file.file}`,
    );
  }
  return problems;
}

/**
 * In sync = nothing pending and no problem (what `npm run db:status` exits 0 for).
 * @param {LedgerState} state
 * @returns {boolean}
 */
export function isInSync(state) {
  return state.pending.length === 0 && migrationProblems(state).length === 0;
}

/**
 * The --remote gate: null when the run may change the database, else the refusal.
 * @param {string} databaseName current_database() of the connection
 * @param {boolean} remote --remote given
 * @returns {string | null}
 */
export function remoteRefusal(databaseName, remote) {
  if (remote || isLocalDatabaseName(databaseName)) {
    return null;
  }
  return (
    `Baza ${databaseName} nie jest lokalna (nazwa nie kończy się na ${LOCAL_DATABASE_SUFFIX}). ` +
    "Jeśli naprawdę chcesz zmienić jej schemat, dodaj --remote."
  );
}

/**
 * `user@host:port/database` of a postgres:// URL, never its password (what the scripts print before they act).
 * @param {string} url
 * @returns {string}
 */
export function describeTarget(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new MigrationError("Adres bazy nie jest poprawnym adresem postgres://.");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new MigrationError("Adres bazy nie jest poprawnym adresem postgres://.");
  }
  const user = decodeURIComponent(parsed.username) || "?";
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, "")) || "?";
  return `${user}@${parsed.hostname || "localhost"}:${parsed.port || "5432"}/${database}`;
}
