import { DATABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_URL } from "astro:env/server";
import { createPgClient, type PgClient } from "@/lib/postgres-client";
import { createServiceClient, type DbClient } from "@/lib/supabase-client";

// The only place that reads the DB credentials. Server-side only (pages, API routes, middleware).
export function getDb(): DbClient | null {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return null;
  }
  return createServiceClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
}

// own-postgres: ONE postgres.js pool per process (a client per call would leak connections), created on the first
// call. Cached on globalThis so Vite's dev reloads, which re-run this module, reuse it instead of stacking pools; a
// changed DATABASE_URL ends the old pool. null when DATABASE_URL is not set.
const PG_POOL = Symbol.for("kolacja.pgPool");

interface PgPool {
  url: string;
  client: PgClient;
}

export function getPg(): PgClient | null {
  if (!DATABASE_URL) {
    return null;
  }
  const store = globalThis as typeof globalThis & { [PG_POOL]?: PgPool };
  const cached = store[PG_POOL];
  if (cached?.url === DATABASE_URL) {
    return cached.client;
  }
  if (cached) {
    void cached.client.end({ timeout: 5 });
  }
  const client = createPgClient(DATABASE_URL);
  store[PG_POOL] = { url: DATABASE_URL, client };
  return client;
}
