import { inject } from "vitest";
import { createPgClient, type DbClient } from "@/lib/postgres-client";
import { LOCAL_DATABASE_SUFFIX } from "../setup/database-guard";

// The integration tests' postgres.js pool over DATABASE_URL — a LOCAL database only: the globalSetup
// tests/setup/database-guard.ts connected once and found that current_database() ends in _local (the name the server
// reports, so a tunnel to a production database on 127.0.0.1 is not local). One pool per test file, opened by the
// first localDb() call; tests/setup/local-pg.ts ends it after the file. Kept apart from helpers.ts (which re-exports
// localDb and hasLocalDb) so the setup file (run for every test file, unit tests too) loads nothing but the client
// factory.

// undefined when the run has no globalSetup (not local either).
const localDatabase = inject("localDatabase") ?? null;

export const hasLocalDb = localDatabase?.endsWith(LOCAL_DATABASE_SUFFIX) === true;

// DATABASE_URL when the guard passed, else null.
export function localDbUrl(): string | null {
  return hasLocalDb ? (process.env.DATABASE_URL ?? null) : null;
}

let pool: DbClient | null = null;

export function localDb(): DbClient {
  if (pool) {
    return pool;
  }
  const url = localDbUrl();
  if (!url) {
    throw new Error(
      `Brak lokalnej bazy: DATABASE_URL musi prowadzić do bazy, której nazwa kończy się na ${LOCAL_DATABASE_SUFFIX} (lokalnie: npm run db:up, potem npm run db:setup).`,
    );
  }
  pool = createPgClient(url);
  return pool;
}

// Ends the pool if this file opened one (the next localDb() call opens a new one).
export async function closeLocalDb(): Promise<void> {
  const current = pool;
  pool = null;
  await current?.end({ timeout: 5 });
}
