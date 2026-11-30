import { createPgClient, type PgClient } from "@/lib/postgres-client";

// own-postgres: the integration tests' postgres.js pool over DATABASE_URL — a LOCAL database only (127.0.0.1 /
// localhost), the same rule as localDb() in helpers.ts. One pool per test file, opened by the first localPg() call;
// tests/setup/local-pg.ts ends it after the file. Kept apart from helpers.ts so the setup file (run for every test
// file, unit tests too) loads nothing but the client factory.

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

export function localPgUrl(): string | null {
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

export const hasLocalPg = localPgUrl() !== null;

let pool: PgClient | null = null;

export function localPg(): PgClient {
  if (pool) {
    return pool;
  }
  const url = localPgUrl();
  if (!url) {
    throw new Error("Brak lokalnej bazy: ustaw DATABASE_URL (127.0.0.1) (npm run env:local).");
  }
  pool = createPgClient(url);
  return pool;
}

// Ends the pool if this file opened one (the next localPg() call opens a new one).
export async function closeLocalPg(): Promise<void> {
  const current = pool;
  pool = null;
  await current?.end({ timeout: 5 });
}
