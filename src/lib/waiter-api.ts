import { getDb, getPg } from "@/lib/db";
import { eventWaiterMessages } from "@/lib/event-waiters/messages";
import type { WaiterSession } from "@/lib/event-waiters/types";
import { isFloorOpen } from "@/lib/floor/rules";
import { httpMessages, jsonError } from "@/lib/http";
import { denied, parseIntId } from "@/lib/panel-api";
import type { PgClient } from "@/lib/postgres-client";
import { errorMessage, maybeOne } from "@/lib/sql";
import type { DbClient } from "@/lib/supabase-client";

// The per-event waiter's guard (event-waiter-access, S-21b; FR-023, FR-029) — the floor guard of the password-less
// door. The middleware has set `locals.waiter` from the waiter cookie (null without a live session: the page then
// redirects to /kelner, the API answers 401). Here, on EVERY request, the event is re-read: it must be the session's
// own event (the id in the path), a real event (never a template), not archived, of an enabled restaurant, on the
// floor right now (isFloorOpen) and within the waiter's own expiry. Anything else — another event's id, a malformed or
// unknown one, an event outside its window — is the identical 404 of every other guard. There is no support branch and
// no staff session here: the platform administrator and staff accounts never get in through this door.

// own-postgres (phases 2–3): `pg` (postgres.js) for the ported services next to `db` (supabase-js) for the rest.
export interface WaiterFloorEvent {
  db: DbClient;
  pg: PgClient;
  waiter: WaiterSession;
  event: { id: number; name: string; restaurantId: number };
  // The event's day ("YYYY-MM-DD").
  date: string;
}

export async function findWaiterFloorEvent(
  locals: App.Locals,
  idParam: string | undefined,
  now: Date = new Date(),
): Promise<WaiterFloorEvent | null> {
  const db = getDb();
  const pg = getPg();
  const waiter = locals.waiter;
  if (!waiter || !db || !pg) {
    return null;
  }
  const id = parseIntId(idParam);
  if (id === null || id !== waiter.eventId || new Date(waiter.expiresAt).getTime() <= now.getTime()) {
    return null;
  }
  const data = await pg<{ name: string; event_date: string; archived_at: string | null; disabled_at: string | null }[]>`
    select e.name, e.event_date, e.archived_at, r.disabled_at
      from public.event e
      join public.restaurant r on r.id = e.restaurant_id
      where e.id = ${id}
        and e.restaurant_id = ${waiter.restaurantId}
        and e.is_template = false
  `
    .then(maybeOne)
    .catch((error: unknown) => {
      throw new Error(`Nie udało się odczytać wydarzenia kelnera: ${errorMessage(error)}`);
    });
  if (data?.disabled_at !== null || !isFloorOpen(data.event_date, data.archived_at, now)) {
    return null;
  }
  return {
    db,
    pg,
    waiter,
    event: { id, name: data.name, restaurantId: waiter.restaurantId },
    date: data.event_date,
  };
}

export async function waiterFloorApi(
  locals: App.Locals,
  idParam: string | undefined,
): Promise<WaiterFloorEvent | Response> {
  if (!locals.waiter) {
    return jsonError(401, eventWaiterMessages(locals.locale).noSession);
  }
  if (!getDb() || !getPg()) {
    return jsonError(503, httpMessages(locals.locale).noDatabase);
  }
  return (await findWaiterFloorEvent(locals, idParam)) ?? denied(locals);
}
