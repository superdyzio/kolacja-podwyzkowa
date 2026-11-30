import { accessFor, type GuestAccess } from "@/lib/access";
import { noAccessMessages } from "@/lib/access/messages";
import { getDb, getPg } from "@/lib/db";
import { httpMessages, jsonError } from "@/lib/http";
import type { PgClient } from "@/lib/postgres-client";
import type { DbClient } from "@/lib/supabase-client";

// Shared prelude of guest API routes (/api/g/<key>/…, S-05 and later S-06..S-08): the middleware has already checked
// the key (and the guest-access switch); this is the second, role-specific check. The current guest is
// `access.guest.id` — routes never take a guest id from the body, query or params.
export function guestApi(locals: App.Locals): { access: GuestAccess; db: DbClient; pg: PgClient } | Response {
  const access = accessFor(locals, "guest");
  if (!access) {
    return jsonError(404, noAccessMessages(locals.locale).title);
  }
  // own-postgres (phases 2–3): `pg` (postgres.js) for the ported services next to `db` (supabase-js) for the rest.
  const db = getDb();
  const pg = getPg();
  if (!db || !pg) {
    return jsonError(503, httpMessages(locals.locale).noDatabase);
  }
  return { access, db, pg };
}
