import { createPgClient, type DbClient } from "@/lib/postgres-client";

// The integration tests' postgres.js pool over DATABASE_URL — a LOCAL database only (127.0.0.1 / localhost). One pool
// per test file, opened by the first localDb() call; tests/setup/local-pg.ts ends it after the file. Kept apart from
// helpers.ts (which re-exports localDb and hasLocalDb) so the setup file (run for every test file, unit tests too)
// loads nothing but the client factory.

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

export function localDbUrl(): string | null {
  const url = process.env.DATABASE_URL;
  if (!url) {
    return null;
  }
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname) ? url : null;
  } catch {
    return null;
  }
}

export const hasLocalDb = localDbUrl() !== null;

let pool: DbClient | null = null;

export function localDb(): DbClient {
  if (pool) {
    return pool;
  }
  const url = localDbUrl();
  if (!url) {
    throw new Error("Brak lokalnej bazy: ustaw DATABASE_URL (127.0.0.1) (npm run env:local).");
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
