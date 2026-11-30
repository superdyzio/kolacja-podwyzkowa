import { DATABASE_URL } from "astro:env/server";
import { createPgClient, type DbClient } from "@/lib/postgres-client";

// The only place that reads the DB credentials. Server-side only (pages, API routes, middleware).
//
// ONE postgres.js pool per process (a client per call would leak connections), created on the first call. Cached on
// globalThis so Vite's dev reloads, which re-run this module, reuse it instead of stacking pools; a changed
// DATABASE_URL ends the old pool. null when DATABASE_URL is not set.
const DB_POOL = Symbol.for("kolacja.pgPool");

interface DbPool {
  url: string;
  client: DbClient;
}

export function getDb(): DbClient | null {
  if (!DATABASE_URL) {
    return null;
  }
  const store = globalThis as typeof globalThis & { [DB_POOL]?: DbPool };
  const cached = store[DB_POOL];
  if (cached?.url === DATABASE_URL) {
    return cached.client;
  }
  if (cached) {
    void cached.client.end({ timeout: 5 });
  }
  const client = createPgClient(DATABASE_URL);
  store[DB_POOL] = { url: DATABASE_URL, client };
  return client;
}
