// Sets up the LOCAL database (own-postgres) in the Docker Compose service `db` (compose.yaml; start it with
// `npm run db:up`): `npm run db:setup` runs db/provision.sql for kp_local (through `docker compose exec -T db psql`),
// sets the fixed local passwords of kp_owner and kp_app, and applies the migrations (scripts/migrate.mjs). Safe to run
// again. `npm run db:reset` (--reset) first drops the database, then sets it up from scratch. --db <name> picks
// another local database (e.g. kp_restore_local); only names ending in _local are accepted.
//
// LOCAL ONLY: kp_owner_local and kp_app_local are fixed throwaway passwords of this container, which listens on
// 127.0.0.1 only. A real server gets its passwords with `\password`, never from a file. The .env lines of kp_local:
//   DATABASE_URL=postgres://kp_app:kp_app_local@127.0.0.1:55432/kp_local
//   MIGRATION_DATABASE_URL=postgres://kp_owner:kp_owner_local@127.0.0.1:55432/kp_local
//
// Usage: npm run db:setup [-- --db <name>_local]
//        npm run db:reset [-- --db <name>_local]

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { parseArgs } from "node:util";
import { LOCAL_DATABASE_SUFFIX } from "./lib/migrations.mjs";

const USAGE = "Użycie: npm run db:setup [-- --db <nazwa>_local]  |  npm run db:reset [-- --db <nazwa>_local]";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LOCAL_PORT = 55432; // compose.yaml
const OWNER_PASSWORD = "kp_owner_local";
const APP_PASSWORD = "kp_app_local";
const DATABASE_NAME = /^[a-z_][a-z0-9_]*$/;

function fail(message) {
  console.error(message);
  process.exit(1);
}

let options;
try {
  ({ values: options } = parseArgs({
    options: { db: { type: "string", default: "kp_local" }, reset: { type: "boolean" } },
    strict: true,
  }));
} catch (error) {
  fail(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
}

const database = options.db;
if (!DATABASE_NAME.test(database) || !database.endsWith(LOCAL_DATABASE_SUFFIX)) {
  fail(
    `Ten skrypt zakłada i czyści tylko lokalną bazę: nazwa musi kończyć się na ${LOCAL_DATABASE_SUFFIX} ` +
      `(małe litery, cyfry, _), a jest ${JSON.stringify(database)}.`,
  );
}

// psql as the container's superuser over its unix socket; the SQL goes in on stdin (`-f -`), so nothing of it ever
// reaches a process's arguments. Notices ("already exists, skipping") stay quiet.
function psql(sqlText, variables = {}) {
  const args = ["compose", "exec", "-T", "-e", "PGOPTIONS=-c client_min_messages=warning", "db"];
  args.push("psql", "-X", "-q", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1");
  for (const [name, value] of Object.entries(variables)) {
    args.push("-v", `${name}=${value}`);
  }
  args.push("-f", "-");
  execFileSync("docker", args, { cwd: ROOT, input: sqlText, stdio: ["pipe", "inherit", "inherit"] });
}

function step(label, action) {
  console.log(label);
  try {
    action();
  } catch (error) {
    const status = /** @type {{ status?: number }} */ (error).status;
    fail(status === undefined ? `Nie udało się: ${String(error)}` : `Nie udało się (kod ${status}).`);
  }
}

try {
  execFileSync("docker", ["compose", "exec", "-T", "db", "pg_isready", "-q", "-h", "127.0.0.1", "-U", "postgres"], {
    cwd: ROOT,
    stdio: "ignore",
  });
} catch {
  fail("Lokalny Postgres nie działa: uruchom go (npm run db:up) i spróbuj ponownie.");
}

if (options.reset) {
  step(`Usuwam bazę ${database}…`, () => psql('drop database if exists :"db" with (force);\n', { db: database }));
}
step(`Przygotowuję bazę ${database} (db/provision.sql)…`, () =>
  psql(readFileSync(`${ROOT}db/provision.sql`, "utf8"), { db: database }),
);
step("Ustawiam lokalne hasła kp_owner i kp_app…", () =>
  psql(`alter role kp_owner password '${OWNER_PASSWORD}';\nalter role kp_app password '${APP_PASSWORD}';\n`),
);

const migrationUrl = `postgres://kp_owner:${OWNER_PASSWORD}@127.0.0.1:${LOCAL_PORT}/${database}`;
step("Migracje (scripts/migrate.mjs)…", () =>
  execFileSync(process.execPath, ["--experimental-strip-types", "scripts/migrate.mjs"], {
    cwd: ROOT,
    env: { ...process.env, MIGRATION_DATABASE_URL: migrationUrl },
    stdio: "inherit",
  }),
);

console.log(`\nGotowe. Lokalne adresy tej bazy (do .env):
  DATABASE_URL=postgres://kp_app:${APP_PASSWORD}@127.0.0.1:${LOCAL_PORT}/${database}
  MIGRATION_DATABASE_URL=${migrationUrl}`);
