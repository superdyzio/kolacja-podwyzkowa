import { generateAccessKey } from "@/lib/access/keys";
import { getGuestGuess } from "@/lib/guesses/service";
import { getGuestOrders } from "@/lib/orders/service";
import { getPublishedVersion, readSnapshotRooms } from "@/lib/seating/service";
import { ALL_GUEST_MODULES, type GuestModules } from "@/lib/modules/rules";
import { getGuestQuiz } from "@/lib/quiz/service";
import type { PgClient } from "@/lib/postgres-client";
import { getGuestRsvp } from "@/lib/rsvp/service";
import { errorMessage, maybeOne, sqlState } from "@/lib/sql";
import type { DbClient } from "@/lib/supabase-client";
import { DEFAULT_CHAIR_PITCH, compareTableNames, isTableShape } from "@/lib/venue/rules";
import type { DrawingTableDto, GuestDrawingDto, GuestLinksDto, GuestSeatDto, GuestStateDto } from "@/types";
import { guestStateVersion, toGuestState, toTablemates } from "./state";

// Personal guest links and the guest's own view (S-05, PRD FR-011..FR-013) of one event. Functions take the client and
// the event id as parameters (no `astro:*`), so they are tested against the local DB; every read and write is limited
// to that event (multi-tenant-events). DB errors always throw; expected outcomes come back as status unions.
//
// Keys live in guest.access_key (the DB default gives every guest one); revoking writes a fresh key, so the old link
// stops working at once. The guest side reads only what the guest may see: their own seat in the latest snapshot and
// the published seating of that snapshot (names at their chairs, what the TV shows anyway).
//
// own-postgres (phases 2–3): the guest's state (getGuestState, getGuestStateVersion) takes `db` (supabase-js) next to
// `pg` for what other areas still read over it — the published version and the snapshot's rooms (seating, area d),
// the order lines (orders, e), the own guess and the quiz (games, f); `pg` for the rest. The last of those areas to be
// ported folds the two clients into one.

const UNIQUE_VIOLATION = "23505";

const polishCollator = new Intl.Collator("pl");

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

export type RevokeGuestKeyResult = { status: "revoked"; key: string } | { status: "not-found" };

// The switch and every guest's link, guests in Polish alphabetical order (like the guest list).
export async function getGuestLinks(db: PgClient, eventId: number): Promise<GuestLinksDto> {
  const [enabled, guests] = await Promise.all([
    getGuestAccessEnabled(db, eventId),
    db<{ id: number; display_name: string; access_key: string }[]>`
      select id, display_name, access_key from public.guest where event_id = ${eventId}
    `.catch((error: unknown) => fail("odczytać linków gości", errorMessage(error))),
  ]);
  return {
    enabled,
    guests: guests
      .map((row) => ({ id: row.id, displayName: row.display_name, key: row.access_key }))
      .sort((a, b) => polishCollator.compare(a.displayName, b.displayName) || a.id - b.id),
  };
}

// Just the switch (the organizer shell card).
export async function getGuestAccessEnabled(db: PgClient, eventId: number): Promise<boolean> {
  const data = await db<{ guest_access_enabled: boolean }[]>`
    select guest_access_enabled from public.event where id = ${eventId}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać dostępu gości", errorMessage(error)));
  return data?.guest_access_enabled ?? false;
}

// Turns guest access on or off (FR-012); answers with the whole links list.
export async function setGuestAccess(db: PgClient, eventId: number, enabled: boolean): Promise<GuestLinksDto> {
  await db`
    update public.event set guest_access_enabled = ${enabled} where id = ${eventId}
  `.catch((error: unknown) => fail("zmienić dostępu gości", errorMessage(error)));
  return getGuestLinks(db, eventId);
}

// Revokes a guest's link by giving them a new key (FR-012). A key collision (practically impossible at 144 bits)
// is retried once with another key.
export async function revokeGuestKey(db: PgClient, eventId: number, guestId: number): Promise<RevokeGuestKeyResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const key = generateAccessKey();
    const data = await db`
      update public.guest set access_key = ${key} where id = ${guestId} and event_id = ${eventId} returning id
    `.catch((error: unknown) => {
      if (sqlState(error) === UNIQUE_VIOLATION && attempt === 0) {
        return null;
      }
      fail("unieważnić linku", errorMessage(error));
    });
    if (data === null) {
      continue;
    }
    return data.length > 0 ? { status: "revoked", key } : { status: "not-found" };
  }
  return fail("unieważnić linku", "powtórzony klucz");
}

interface GuestSeatRow {
  seat: number;
  snapshot_table_id: number;
  name: string;
  room_name: string;
  seat_count: number;
  shape: string;
  pos_x: number;
  pos_y: number;
}

// The guest's own seat in snapshot `snapshotId` (one row, its snapshot table joined), or null; then the other seats
// of that snapshot table (names as published, the same the TV shows) as the tablemates.
async function guestSeat(db: PgClient, snapshotId: number, guestId: number): Promise<GuestSeatDto | null> {
  const data = await db<GuestSeatRow[]>`
    select s.seat, s.snapshot_table_id, t.name, t.room_name, t.seat_count, t.shape, t.pos_x, t.pos_y
      from public.seating_snapshot_seat s
      join public.seating_snapshot_table t on t.id = s.snapshot_table_id
      where s.snapshot_id = ${snapshotId} and s.guest_id = ${guestId}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać miejsca", errorMessage(error)));
  if (!data) {
    return null;
  }
  if (!isTableShape(data.shape)) {
    fail("odczytać miejsca", `nieznany typ stolika ${data.shape}`);
  }
  const others = await db<{ seat: number; guest_name: string }[]>`
    select seat, guest_name
      from public.seating_snapshot_seat
      where snapshot_table_id = ${data.snapshot_table_id} and seat <> ${data.seat}
  `.catch((error: unknown) => fail("odczytać stolika", errorMessage(error)));
  const shape = data.shape;
  return {
    table: data.name,
    room: data.room_name,
    seat: data.seat,
    shape,
    seatCount: data.seat_count,
    x: data.pos_x,
    y: data.pos_y,
    tablemates: toTablemates(
      { shape, seatCount: data.seat_count },
      data.seat,
      others.map((row) => ({ seat: row.seat, name: row.guest_name })),
    ),
  };
}

// The drawing of snapshot `snapshotId` as a guest may see it (venue-drawing): every table's geometry and name, the
// outlined rooms, the pitch and (guest-venue-names) the published names at their chairs — what the TV shows, no ids. A
// guest deleted since has no seat row (guest-erasure), so their chair is empty. own-postgres: `db` only for the
// snapshot's rooms (readSnapshotRooms, seating), until area d.
async function guestDrawing(db: DbClient, pg: PgClient, snapshotId: number): Promise<GuestDrawingDto> {
  const drawn = (error: unknown) => fail("odczytać rysunku sali", errorMessage(error));
  const [snapshot, tables, seats, rooms] = await Promise.all([
    pg<{ chair_pitch: number | null }[]>`
      select chair_pitch from public.seating_snapshot where id = ${snapshotId}
    `
      .then(maybeOne)
      .catch(drawn),
    pg<
      {
        id: number;
        name: string;
        room_name: string;
        shape: string;
        seat_count: number;
        pos_x: number;
        pos_y: number;
        rotation: number | null;
      }[]
    >`
      select id, name, room_name, shape, seat_count, pos_x, pos_y, rotation
        from public.seating_snapshot_table
        where snapshot_id = ${snapshotId}
    `.catch(drawn),
    pg<{ snapshot_table_id: number; seat: number; guest_name: string }[]>`
      select snapshot_table_id, seat, guest_name from public.seating_snapshot_seat where snapshot_id = ${snapshotId}
    `.catch(drawn),
    readSnapshotRooms(db, snapshotId),
  ]);
  return {
    chairPitch: snapshot?.chair_pitch ?? DEFAULT_CHAIR_PITCH,
    rooms,
    tables: tables
      .flatMap((table): DrawingTableDto[] =>
        isTableShape(table.shape)
          ? [
              {
                name: table.name,
                room: table.room_name,
                shape: table.shape,
                seatCount: table.seat_count,
                x: table.pos_x,
                y: table.pos_y,
                rotation: table.rotation ?? 0,
                seats: seats
                  .filter((seat) => seat.snapshot_table_id === table.id)
                  .sort((a, b) => a.seat - b.seat)
                  .map((seat) => ({ seat: seat.seat, name: seat.guest_name })),
              },
            ]
          : [],
      )
      .sort((a, b) => compareTableNames(a.name, b.name)),
  };
}

// What the guest's phone shows: their current name, their seat in the latest PUBLISHED arrangement with the drawing
// of that arrangement, (S-06) the guess intake flag with their own guess and (guest-delivered) their order lines.
// `eventId` is the guest's own event (GuestAccess.event.id).
export async function getGuestState(
  db: DbClient,
  pg: PgClient,
  eventId: number,
  guest: { id: number; displayName: string },
  modules: GuestModules = ALL_GUEST_MODULES,
): Promise<GuestStateDto> {
  const [published, guess, orders, rsvp, quiz] = await Promise.all([
    getPublishedVersion(db, eventId),
    getGuestGuess(db, eventId, guest.id),
    getGuestOrders(db, guest.id),
    // guest-rsvp-menu: the guest's own RSVP (null while off), the same RPC as the 204 path.
    getGuestRsvp(pg, eventId, guest.id),
    // pub-quiz: the guest's own quiz, read only while the module is on (the same RPC as the 204 path).
    modules.pubQuiz ? getGuestQuiz(db, eventId, guest.id) : Promise.resolve(null),
  ]);
  const snapshotId = published.snapshotId;
  const seat = snapshotId === null ? null : await guestSeat(pg, snapshotId, guest.id);
  // Only a seated guest sees the drawing (state.ts drops it otherwise): unseated phones skip its queries.
  const drawing = snapshotId === null || seat === null ? null : await guestDrawing(db, pg, snapshotId);
  return toGuestState({
    seatingVersion: published.version,
    snapshotId: published.snapshotId,
    planVersion: published.planVersion,
    erasedSeats: published.erasedSeats,
    name: guest.displayName,
    seat,
    guess,
    drawing,
    orders,
    modules,
    rsvp,
    quiz,
  });
}

// The guest's polling token without reading any seat (the 204 path): the published version, the own guess and the
// order lines (the same RPC and mapping as getGuestState, so both give the same token) in parallel, one round trip.
export async function getGuestStateVersion(
  db: DbClient,
  pg: PgClient,
  eventId: number,
  guest: { id: number; displayName: string },
  modules: GuestModules = ALL_GUEST_MODULES,
): Promise<string> {
  const [published, guess, orders, rsvp, quiz] = await Promise.all([
    getPublishedVersion(db, eventId),
    getGuestGuess(db, eventId, guest.id),
    getGuestOrders(db, guest.id),
    getGuestRsvp(pg, eventId, guest.id),
    modules.pubQuiz ? getGuestQuiz(db, eventId, guest.id) : Promise.resolve(null),
  ]);
  return guestStateVersion(
    published.version,
    guest.displayName,
    guess,
    orders,
    modules,
    rsvp,
    quiz,
    published.erasedSeats,
  );
}
