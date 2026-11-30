import type { TestProject } from "vitest/node";
import { createPgClient } from "../../src/lib/postgres-client";

// Vitest globalSetup (own-postgres): the one "local database only" rule of the tests. Once per run, in the main
// process, it connects with DATABASE_URL and reads current_database(); the DB tests run only when that name ends in
// _local (tests/integration/local-pg.ts reads it through inject). The name comes from the server, not from the URL,
// so the rule holds for a production database reached through an SSH tunnel on 127.0.0.1 (kp_prod is not _local).
// Without DATABASE_URL (the CI lint job), with an unreachable server or with another database the DB tests skip and
// this prints one warning. Only the client factory is imported: the run of every test file waits for this.

export const LOCAL_DATABASE_SUFFIX = "_local";

declare module "vitest" {
  export interface ProvidedContext {
    // current_database() of DATABASE_URL when it ends in _local, else null (no URL, no connection or another name).
    localDatabase: string | null;
  }
}

function warn(reason: string): void {
  process.stderr.write(`\n[database-guard] Testy bazy danych pominięte: ${reason}\n\n`);
}

// host:port/database of the URL, never its password.
function describeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname || "localhost"}:${parsed.port || "5432"}${parsed.pathname}`;
  } catch {
    return "(niepoprawny adres)";
  }
}

async function connectedDatabase(url: string): Promise<string> {
  const db = createPgClient(url, { max: 1 });
  try {
    const [row] = await db<{ name: string }[]>`select current_database() as name`;
    return row.name;
  } finally {
    await db.end({ timeout: 5 });
  }
}

export default async function setup(project: TestProject): Promise<void> {
  project.provide("localDatabase", null);
  // The main process does not get the config's `test.env` (.env through loadEnv) on process.env; the workers do.
  const url = project.config.env.DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) {
    warn("brak DATABASE_URL (lokalnie: npm run db:up, potem npm run db:setup).");
    return;
  }
  let name: string;
  try {
    name = await connectedDatabase(url);
  } catch (error) {
    warn(`nie udało się połączyć z ${describeUrl(url)} (${error instanceof Error ? error.message : String(error)}).`);
    return;
  }
  if (!name.endsWith(LOCAL_DATABASE_SUFFIX)) {
    warn(
      `DATABASE_URL prowadzi do bazy ${name} (${describeUrl(url)}), a testy zmieniają dane tylko w bazie, ` +
        `której nazwa kończy się na ${LOCAL_DATABASE_SUFFIX}.`,
    );
    return;
  }
  project.provide("localDatabase", name);
}
