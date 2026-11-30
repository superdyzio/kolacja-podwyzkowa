import { createEvent, createRestaurant } from "@/lib/event";
import type { PgClient } from "@/lib/postgres-client";
import { maybeOne, one } from "@/lib/sql";
import { createServiceClient, type DbClient } from "@/lib/supabase-client";
import { localPg } from "./local-pg";

// Integration tests run only against a LOCAL Supabase (127.0.0.1 / localhost) so they can never touch a hosted
// database, even if .env points at one. Without local credentials they are skipped (e.g. in the CI lint job).

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

export interface LocalDbEnv {
  url: string;
  serviceRoleKey: string;
}

export function localDbEnv(): LocalDbEnv | null {
  const url = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) {
    return null;
  }
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname) ? { url, serviceRoleKey } : null;
  } catch {
    return null;
  }
}

export const hasLocalDb = localDbEnv() !== null;

export function localDb(): DbClient {
  const env = localDbEnv();
  if (!env) {
    throw new Error(
      "Brak lokalnej bazy: ustaw SUPABASE_URL (127.0.0.1) i SUPABASE_SERVICE_ROLE_KEY (npm run env:local).",
    );
  }
  return createServiceClient(env.url, env.serviceRoleKey);
}

// own-postgres: the postgres.js client over DATABASE_URL (local only, one pool per test file, closed after it).
export { hasLocalPg, localPg } from "./local-pg";

// multi-tenant-events: every test file works on its OWN restaurant and event (never on events that were already in
// the DB, which may be real data) and deletes them afterwards; every row of the event goes with it (ON DELETE CASCADE).
export interface TestEvent {
  id: number;
  restaurantId: number;
  name: string;
  organizerKey: string;
  tvKey: string;
  restaurantKey: string;
}

export async function readEventKeys(
  _db: DbClient | PgClient,
  eventId: number,
): Promise<{ name: string; organizerKey: string; tvKey: string; restaurantKey: string }> {
  const db = localPg();
  const data = one(
    await db<{ name: string; organizer_key: string; tv_key: string; restaurant_key: string }[]>`
      select name, organizer_key, tv_key, restaurant_key from public.event where id = ${eventId}
    `,
  );
  return {
    name: data.name,
    organizerKey: data.organizer_key,
    tvKey: data.tv_key,
    restaurantKey: data.restaurant_key,
  };
}

// A fresh restaurant with one event (with the starter questions, like every new event); remove with
// releaseTestEvent(). Created through event.ts on localPg().
export async function createTestEvent(_db: DbClient | PgClient, label = "test"): Promise<TestEvent> {
  const tag = testTag();
  const restaurant = await createRestaurant(localPg(), `Restauracja ${label} ${tag}`);
  const result = await createEvent(localPg(), { restaurantId: restaurant.id, name: `Wydarzenie ${label} ${tag}` });
  if (result.status !== "created") {
    throw new Error("Nie udało się utworzyć testowego wydarzenia.");
  }
  return { ...result.event, restaurantId: restaurant.id };
}

// Deletes the test's event (everything in it cascades) and then its restaurant.
export async function releaseTestEvent(_db: DbClient | PgClient, event: TestEvent | undefined): Promise<void> {
  if (!event) {
    return;
  }
  const db = localPg();
  await db`delete from public.event where id = ${event.id}`;
  await db`delete from public.restaurant where id = ${event.restaurantId}`;
}

// A short random tag for names created by a test run, so they never collide with real guests (display names are
// unique per event) and can be told apart from them.
export function testTag(): string {
  return Math.random().toString(36).slice(2, 8);
}

// Deletes only the given rooms (rows a test created itself); their tables go with them (ON DELETE CASCADE).
export async function deleteTestRooms(_db: DbClient | PgClient, ids: readonly number[]): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await localPg()`delete from public.venue_room where id = any(${[...ids]})`;
}

// The venue plan is one per event: a test may upload one only when none exists (it would overwrite another test's).
export async function planExists(_db: DbClient | PgClient, eventId: number): Promise<boolean> {
  const rows = await localPg()`select event_id from public.venue_plan where event_id = ${eventId}`;
  return maybeOne(rows) !== null;
}

export async function deleteTestPlan(_db: DbClient | PgClient, eventId: number): Promise<void> {
  await localPg()`delete from public.venue_plan where event_id = ${eventId}`;
}

// A valid 1×1 PNG (68 bytes).
export const TINY_PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (char) => char.charCodeAt(0),
);

// Deletes only the given guests (rows a test created itself). Groups that drop below 2 members dissolve on their own.
export async function deleteTestGuests(_db: DbClient | PgClient, ids: readonly number[]): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await localPg()`delete from public.guest where id = any(${[...ids]})`;
}

// Deletes only the given seating snapshots (ones a test published itself); their tables and seats go with them.
export async function deleteTestSnapshots(_db: DbClient | PgClient, ids: readonly number[]): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await localPg()`delete from public.seating_snapshot where id = any(${[...ids]})`;
}

export async function countSnapshots(_db: DbClient | PgClient, eventId: number): Promise<number> {
  const row = one(
    await localPg()<{ count: number }[]>`
      select count(*) as count from public.seating_snapshot where event_id = ${eventId}
    `,
  );
  return row.count;
}

// A room with tables and a few guests created for one test (tagged names); remove with cleanupTestSeating().
export interface TestSeating {
  roomId: number;
  tableIds: number[];
  guestIds: number[];
  guestNames: string[];
  tableNames: string[];
}

export async function createTestSeating(
  _db: DbClient | PgClient,
  eventId: number,
  tag: string,
  tables: { seatCount: number; shape: "round" | "rectangular" }[],
  guestCount: number,
): Promise<TestSeating> {
  const db = localPg();
  const room = one(
    await db<{ id: number }[]>`
      insert into public.venue_room (event_id, name) values (${eventId}, ${`Sala ${tag}`}) returning id
    `,
  );
  const tableNames = tables.map((_, index) => `T${index + 1} ${tag}`);
  const tableRows =
    tables.length === 0
      ? []
      : await db<{ id: number; name: string }[]>`
          insert into public.venue_table ${db(
            tables.map((t, index) => ({
              event_id: eventId,
              room_id: room.id,
              name: tableNames[index] ?? "",
              seat_count: t.seatCount,
              shape: t.shape,
              pos_x: 0.1 * (index + 1),
              pos_y: 0.5,
            })),
          )}
          returning id, name
        `;
  const guestNames = Array.from({ length: guestCount }, (_, index) => `G${index + 1} ${tag}`);
  const guestRows = await insertGuests(eventId, guestNames);
  const tableIdByName = new Map(tableRows.map((row) => [row.name, row.id]));
  const guestIdByName = new Map(guestRows.map((row) => [row.display_name, row.id]));
  return {
    roomId: room.id,
    tableIds: tableNames.map((name) => tableIdByName.get(name) ?? 0),
    guestIds: guestNames.map((name) => guestIdByName.get(name) ?? 0),
    guestNames,
    tableNames,
  };
}

// Guests by name (an empty list inserts nothing, as PostgREST did).
async function insertGuests(
  eventId: number,
  names: readonly string[],
): Promise<{ id: number; display_name: string }[]> {
  if (names.length === 0) {
    return [];
  }
  const db = localPg();
  const rows = await db<{ id: number; display_name: string }[]>`
    insert into public.guest ${db(names.map((display_name) => ({ event_id: eventId, display_name })))}
    returning id, display_name
  `;
  return [...rows];
}

// Removes what createTestSeating() made (seat rows go with their guests and tables).
export async function cleanupTestSeating(db: DbClient | PgClient, seating: TestSeating | null): Promise<void> {
  if (!seating) {
    return;
  }
  await deleteTestGuests(db, seating.guestIds);
  await deleteTestRooms(db, [seating.roomId]);
}

// The guest-access switch (S-05) is shared event state: tests read it first and put it back afterwards.
export async function readGuestAccessEnabled(_db: DbClient | PgClient, eventId: number): Promise<boolean> {
  const data = one(
    await localPg()<{ guest_access_enabled: boolean }[]>`
      select guest_access_enabled from public.event where id = ${eventId}
    `,
  );
  return data.guest_access_enabled;
}

export async function writeGuestAccessEnabled(
  _db: DbClient | PgClient,
  eventId: number,
  enabled: boolean,
): Promise<void> {
  await localPg()`update public.event set guest_access_enabled = ${enabled} where id = ${eventId}`;
}

// Personal link keys of the given guests (S-05), by guest id.
export async function readGuestKeys(_db: DbClient | PgClient, ids: readonly number[]): Promise<Map<number, string>> {
  const rows = await localPg()<{ id: number; access_key: string }[]>`
    select id, access_key from public.guest where id = any(${[...ids]})
  `;
  return new Map(rows.map((row) => [row.id, row.access_key]));
}

// The guess intake switch and the correct amount (S-06) are shared event state: tests read them first and put them
// back afterwards.
export interface GuessSettings {
  intakeOpen: boolean;
  correctAmountGrosze: number | null;
}

export async function readGuessSettings(_db: DbClient | PgClient, eventId: number): Promise<GuessSettings> {
  const data = one(
    await localPg()<{ guess_intake_open: boolean; correct_amount_grosze: number | null }[]>`
      select guess_intake_open, correct_amount_grosze from public.event where id = ${eventId}
    `,
  );
  return { intakeOpen: data.guess_intake_open, correctAmountGrosze: data.correct_amount_grosze };
}

export async function writeGuessSettings(
  _db: DbClient | PgClient,
  eventId: number,
  settings: GuessSettings,
): Promise<void> {
  await localPg()`
    update public.event
      set guess_intake_open = ${settings.intakeOpen}, correct_amount_grosze = ${settings.correctAmountGrosze}
      where id = ${eventId}
  `;
}

// Guests created for one test (tagged names, in this order); remove with deleteTestGuests().
export async function createTestGuests(
  _db: DbClient | PgClient,
  eventId: number,
  tag: string,
  count: number,
): Promise<{ ids: number[]; names: string[] }> {
  const names = Array.from({ length: count }, (_, index) => `G${index + 1} ${tag}`);
  const rows = await insertGuests(eventId, names);
  const idByName = new Map(rows.map((row) => [row.display_name, row.id]));
  return { ids: names.map((name) => idByName.get(name) ?? 0), names };
}

// Deletes only the given questions (rows a test created itself, S-07); the event's real questions stay.
export async function deleteTestQuestions(_db: DbClient | PgClient, ids: readonly number[]): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await localPg()`delete from public.question where id = any(${[...ids]})`;
}
