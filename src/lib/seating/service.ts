import type { Database } from "@/db/database.types";
import { getGuestList } from "@/lib/guests/service";
import type { Locale } from "@/lib/i18n/locale";
import type { PgClient } from "@/lib/postgres-client";
import { errorMessage, json, maybeOne, rpcValue, rpcVoid, sqlState } from "@/lib/sql";
import { DEFAULT_CHAIR_PITCH, compareTableNames, isTableShape } from "@/lib/venue/rules";
import { getVenue } from "@/lib/venue/service";
import type {
  DraftSeatDto,
  DrawingRoomDto,
  NeighbourHistoryDto,
  PublicationDto,
  PublishedSeatingDto,
  SeatAssignmentDto,
  SeatOccupantDto,
  SeatingBoardDto,
  SeatingSnapshot,
  SnapshotSeat,
  SnapshotTable,
  TvSeatingDto,
} from "@/types";
import { describeDraftProblem, describeRestore, restoreSeats, validateDraft } from "./draft";
import { neighbourPairs, type PairSeat, type PairTable } from "./neighbours";
import { isUpToDate, seatingVersion, toPublishedSeating, toTvSeating } from "./published";

// The working seating arrangement, publishing and the published reads (PRD FR-004, FR-007, FR-008) of one event.
// Functions take the client and the event id as parameters (no `astro:*`), so they are tested against the local DB;
// every read and write is limited to that event (multi-tenant-events). DB errors always throw; expected outcomes
// come back as status unions.
//
// Moves go through the DB function seat_guest() (atomic seat / move / swap / replace, pinned guests locked);
// publishing goes through publish_seating() (one consistent copy into a new snapshot). See the seating migration.

type Tables = Database["public"]["Tables"];
type SnapshotTableColumns = Pick<
  Tables["seating_snapshot_table"]["Row"],
  "id" | "table_id" | "room_name" | "name" | "seat_count" | "shape" | "pos_x" | "pos_y" | "rotation"
>;
type SnapshotSeatColumns = Pick<
  Tables["seating_snapshot_seat"]["Row"],
  "snapshot_table_id" | "seat" | "guest_id" | "guest_name"
>;
type SnapshotRoomColumns = Pick<
  Tables["seating_snapshot_room"]["Row"],
  "room_name" | "outline_x" | "outline_y" | "outline_w" | "outline_h"
>;

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

// The DETAIL line of a PostgresError (PostgREST called it `details`), else "". Read for a column name only: never
// logged (it can name the failing row).
function errorDetail(error: unknown): string {
  if (typeof error === "object" && error !== null && "detail" in error && typeof error.detail === "string") {
    return error.detail;
  }
  return "";
}

export type SeatGuestResult =
  | { status: "seated" }
  | { status: "guest-not-found" }
  | { status: "table-not-found" }
  | { status: "seat-out-of-range" }
  | { status: "guest-pinned"; guestName: string }
  | { status: "seat-pinned"; occupantName: string };

export type UnseatGuestResult =
  { status: "unseated" } | { status: "guest-not-found" } | { status: "pinned"; guestName: string };

export type SetPinnedResult = { status: "updated" } | { status: "guest-not-found" } | { status: "not-seated" };

export type PublishSeatingResult =
  { status: "published"; snapshotId: number } | { status: "unchanged"; snapshotId: number };

// The working arrangement, by table and seat.
export async function getAssignments(db: PgClient, eventId: number): Promise<SeatAssignmentDto[]> {
  const rows = await db<{ guest_id: number; table_id: number; seat: number; is_pinned: boolean }[]>`
    select guest_id, table_id, seat, is_pinned
      from public.seat_assignment
      where event_id = ${eventId}
      order by table_id, seat
  `.catch((error: unknown) => fail("odczytać rozsadzenia", errorMessage(error)));
  return rows.map((row) => ({ guestId: row.guest_id, tableId: row.table_id, seat: row.seat, pinned: row.is_pinned }));
}

async function guestName(db: PgClient, eventId: number, guestId: number): Promise<string | null> {
  const data = await db<{ display_name: string }[]>`
    select display_name from public.guest where id = ${guestId} and event_id = ${eventId}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać gościa", errorMessage(error)));
  return data?.display_name ?? null;
}

async function occupantName(db: PgClient, eventId: number, tableId: number, seat: number): Promise<string> {
  const data = await db<{ guest_id: number }[]>`
    select guest_id
      from public.seat_assignment
      where event_id = ${eventId} and table_id = ${tableId} and seat = ${seat}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać miejsca", errorMessage(error)));
  return (data ? await guestName(db, eventId, data.guest_id) : null) ?? "?";
}

// Seats a guest on (table, seat): an empty seat → move there; a seat taken by someone → swap when the guest had a
// seat, otherwise the occupant becomes unseated; the guest's own seat → no change. Pinned guests are never moved.
export async function seatGuest(
  db: PgClient,
  eventId: number,
  guestId: number,
  tableId: number,
  seat: number,
): Promise<SeatGuestResult> {
  try {
    await rpcVoid(db, "seat_guest", {
      p_event_id: eventId,
      p_guest_id: guestId,
      p_table_id: tableId,
      p_seat: seat,
    });
    return { status: "seated" };
  } catch (error) {
    switch (errorMessage(error)) {
      case "GUEST_NOT_FOUND":
        return { status: "guest-not-found" };
      case "TABLE_NOT_FOUND":
        return { status: "table-not-found" };
      case "SEAT_OUT_OF_RANGE":
        return { status: "seat-out-of-range" };
      case "GUEST_PINNED":
        return { status: "guest-pinned", guestName: (await guestName(db, eventId, guestId)) ?? "?" };
      case "SEAT_PINNED":
        return { status: "seat-pinned", occupantName: await occupantName(db, eventId, tableId, seat) };
      default:
        // The guest or the table deleted in another tab between the function's check and its insert.
        if (sqlState(error) === "23503") {
          return errorDetail(error).includes("guest_id")
            ? { status: "guest-not-found" }
            : { status: "table-not-found" };
        }
        fail("posadzić gościa", errorMessage(error));
    }
  }
}

// Frees a guest's seat (a guest without a seat stays without one). A pinned guest must be unpinned first.
export async function unseatGuest(db: PgClient, eventId: number, guestId: number): Promise<UnseatGuestResult> {
  const deleted = await db`
    delete from public.seat_assignment
      where event_id = ${eventId} and guest_id = ${guestId} and is_pinned = false
      returning guest_id
  `.catch((error: unknown) => fail("zwolnić miejsca", errorMessage(error)));
  if (deleted.length > 0) {
    return { status: "unseated" };
  }
  const name = await guestName(db, eventId, guestId);
  if (name === null) {
    return { status: "guest-not-found" };
  }
  const pinned = await db<{ guest_id: number }[]>`
    select guest_id from public.seat_assignment where event_id = ${eventId} and guest_id = ${guestId}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać miejsca", errorMessage(error)));
  return pinned ? { status: "pinned", guestName: name } : { status: "unseated" };
}

// Pins a seated guest to their seat (FR-004) or unpins them.
export async function setPinned(
  db: PgClient,
  eventId: number,
  guestId: number,
  pinned: boolean,
): Promise<SetPinnedResult> {
  const updated = await db`
    update public.seat_assignment set is_pinned = ${pinned}
      where event_id = ${eventId} and guest_id = ${guestId}
      returning guest_id
  `.catch((error: unknown) => fail("przypiąć miejsca", errorMessage(error)));
  if (updated.length > 0) {
    return { status: "updated" };
  }
  return (await guestName(db, eventId, guestId)) === null ? { status: "guest-not-found" } : { status: "not-seated" };
}

export interface SnapshotRow {
  id: number;
  published_at: string;
  chair_pitch: number | null;
  // guest-erasure: seats erased since the publish (the TV's token and the guest's hashed part carry it).
  erased_seats: number;
}

async function latestSnapshotRow(db: PgClient, eventId: number): Promise<SnapshotRow | null> {
  return db<SnapshotRow[]>`
    select id, published_at, chair_pitch, erased_seats
      from public.seating_snapshot
      where event_id = ${eventId}
      order by id desc
      limit 1
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać publikacji", errorMessage(error)));
}

// The snapshot's room rows → the outlined rooms by name (shared with the temporary supabase reader,
// legacy-supabase.ts).
export function toSnapshotRooms(rows: readonly SnapshotRoomColumns[]): DrawingRoomDto[] {
  return rows
    .map((room) => ({
      name: room.room_name,
      x: room.outline_x,
      y: room.outline_y,
      width: room.outline_w,
      height: room.outline_h,
    }))
    .sort((a, b) => compareTableNames(a.name, b.name));
}

// The outlined rooms of a snapshot, by name (snapshots published before the drawing have none). Callers pass the id of
// a snapshot they already read for their event (the snapshot's child rows carry no event id of their own).
export async function readSnapshotRooms(db: PgClient, snapshotId: number): Promise<DrawingRoomDto[]> {
  // In id order before the sort by name, so equal names keep one order on every read.
  const rows = await db<SnapshotRoomColumns[]>`
    select room_name, outline_x, outline_y, outline_w, outline_h
      from public.seating_snapshot_room
      where snapshot_id = ${snapshotId}
      order by id
  `.catch((error: unknown) => fail("odczytać publikacji", errorMessage(error)));
  return toSnapshotRooms(rows);
}

// A snapshot row with its tables (by id), seats (by table and seat) and rooms → the snapshot (shared with the
// temporary supabase reader, legacy-supabase.ts).
export function toSeatingSnapshot(
  row: SnapshotRow,
  tables: readonly SnapshotTableColumns[],
  seats: readonly SnapshotSeatColumns[],
  rooms: DrawingRoomDto[],
): SeatingSnapshot {
  return {
    id: row.id,
    publishedAt: new Date(row.published_at).toISOString(),
    // Snapshots published before the drawing existed: the defaults (they still count as up to date).
    chairPitch: row.chair_pitch ?? DEFAULT_CHAIR_PITCH,
    rooms,
    erasedSeats: row.erased_seats,
    tables: tables.map((table): SnapshotTable => {
      if (!isTableShape(table.shape)) {
        fail("odczytać publikacji", `nieznany typ stolika ${table.shape}`);
      }
      return {
        snapshotTableId: table.id,
        tableId: table.table_id,
        roomName: table.room_name,
        name: table.name,
        seatCount: table.seat_count,
        shape: table.shape,
        x: table.pos_x,
        y: table.pos_y,
        rotation: table.rotation ?? 0,
      };
    }),
    seats: seats.map((seat): SnapshotSeat => ({
      snapshotTableId: seat.snapshot_table_id,
      seat: seat.seat,
      guestId: seat.guest_id,
      guestName: seat.guest_name,
    })),
  };
}

async function readSnapshot(db: PgClient, row: SnapshotRow): Promise<SeatingSnapshot> {
  const read = (error: unknown) => fail("odczytać publikacji", errorMessage(error));
  const [tables, seats, rooms] = await Promise.all([
    db<SnapshotTableColumns[]>`
      select id, table_id, room_name, name, seat_count, shape, pos_x, pos_y, rotation
        from public.seating_snapshot_table
        where snapshot_id = ${row.id}
        order by id
    `.catch(read),
    // An explicit order: without it the rows came back in whatever order the plan chose (an index or a sequential
    // scan, which changes with the table's statistics), so two reads of the same snapshot could differ.
    db<SnapshotSeatColumns[]>`
      select snapshot_table_id, seat, guest_id, guest_name
        from public.seating_snapshot_seat
        where snapshot_id = ${row.id}
        order by snapshot_table_id, seat
    `.catch(read),
    readSnapshotRooms(db, row.id),
  ]);
  return toSeatingSnapshot(row, tables, seats, rooms);
}

// The currently published arrangement (the snapshot with the highest id), or null before the first publish.
export async function getLatestSnapshot(db: PgClient, eventId: number): Promise<SeatingSnapshot | null> {
  const row = await latestSnapshotRow(db, eventId);
  return row ? readSnapshot(db, row) : null;
}

// One snapshot of the event; null when the id is unknown or belongs to another event.
export async function getSnapshot(db: PgClient, eventId: number, id: number): Promise<SeatingSnapshot | null> {
  const data = await db<SnapshotRow[]>`
    select id, published_at, chair_pitch, erased_seats
      from public.seating_snapshot
      where id = ${id} and event_id = ${eventId}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać publikacji", errorMessage(error)));
  return data ? readSnapshot(db, data) : null;
}

// The snapshot published before the latest one (S-04 "back to the previous arrangement"), or null. Its own query,
// so latestSnapshotRow (TV polling) stays a one-row read.
async function previousSnapshotRow(db: PgClient, eventId: number): Promise<SnapshotRow | null> {
  return db<SnapshotRow[]>`
    select id, published_at, chair_pitch, erased_seats
      from public.seating_snapshot
      where event_id = ${eventId}
      order by id desc
      limit 1 offset 1
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać publikacji", errorMessage(error)));
}

function toPublication(row: { id: number; published_at: string } | null): PublicationDto | null {
  return row ? { snapshotId: row.id, publishedAt: new Date(row.published_at).toISOString() } : null;
}

// Everything the organizer seating page shows, including whether the TV is up to date.
export async function getSeatingBoard(db: PgClient, eventId: number): Promise<SeatingBoardDto> {
  const [guestList, venue, assignments, latest, previous] = await Promise.all([
    getGuestList(db, eventId),
    getVenue(db, eventId),
    getAssignments(db, eventId),
    getLatestSnapshot(db, eventId),
    previousSnapshotRow(db, eventId),
  ]);
  return {
    guestList,
    venue,
    assignments,
    published: latest ? { snapshotId: latest.id, publishedAt: latest.publishedAt } : null,
    previous: toPublication(previous),
    upToDate: isUpToDate(latest, { guestList, venue, assignments }),
  };
}

// Publishes the working arrangement as a new snapshot — unless it would be identical to the latest one.
export async function publishSeating(db: PgClient, eventId: number): Promise<PublishSeatingResult> {
  const [guestList, venue, assignments, latest] = await Promise.all([
    getGuestList(db, eventId),
    getVenue(db, eventId),
    getAssignments(db, eventId),
    getLatestSnapshot(db, eventId),
  ]);
  if (latest && isUpToDate(latest, { guestList, venue, assignments })) {
    return { status: "unchanged", snapshotId: latest.id };
  }
  const snapshotId = await rpcValue<number>(db, "publish_seating", { p_event_id: eventId }).catch((error: unknown) =>
    fail("opublikować rozsadzenia", errorMessage(error)),
  );
  return { status: "published", snapshotId };
}

export async function getPlanVersion(db: PgClient, eventId: number): Promise<number | null> {
  const data = await db<{ updated_at: string }[]>`
    select updated_at from public.venue_plan where event_id = ${eventId}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać planu", errorMessage(error)));
  return data ? Date.parse(data.updated_at) : null;
}

// What is published now, without reading it: the latest snapshot id, the plan version, the seats erased from that
// snapshot since (guest-erasure) and the two-part polling token (two tiny queries, no seats). The TV and guest phones
// (S-05) poll against this; `version` is the guests' prefix — the TV's token adds the erasures (getSeatingVersion).
export interface PublishedVersion {
  snapshotId: number | null;
  planVersion: number | null;
  erasedSeats: number;
  version: string;
}

export async function getPublishedVersion(db: PgClient, eventId: number): Promise<PublishedVersion> {
  const [latest, plan] = await Promise.all([latestSnapshotRow(db, eventId), getPlanVersion(db, eventId)]);
  const snapshotId = latest?.id ?? null;
  return {
    snapshotId,
    planVersion: plan,
    erasedSeats: latest?.erased_seats ?? 0,
    version: seatingVersion(snapshotId, plan),
  };
}

// The polling token of what the TV shows (latest snapshot id with its erasures + plan version; = toTvSeating's
// version). Differs from getPublishedVersion().version once a published guest was deleted (guest-erasure).
export async function getSeatingVersion(db: PgClient, eventId: number): Promise<string> {
  const published = await getPublishedVersion(db, eventId);
  return seatingVersion(published.snapshotId, published.planVersion, published.erasedSeats);
}

// The TV state: the latest snapshot as names on tables, plus the plan version for the image URL.
export async function getTvSeating(db: PgClient, eventId: number): Promise<TvSeatingDto> {
  const [latest, plan] = await Promise.all([getLatestSnapshot(db, eventId), getPlanVersion(db, eventId)]);
  return toTvSeating(latest, plan);
}

// The latest published arrangement for the organizer's offline readout (S-09): names on seats with the room, no ids;
// null before the first publish.
export async function getPublishedSeating(db: PgClient, eventId: number): Promise<PublishedSeatingDto | null> {
  return toPublishedSeating(await getLatestSnapshot(db, eventId));
}

// Who sits where in the working arrangement (venue page confirmations), by table and seat. own-postgres: ported with
// area b (its venue and template callers); one read, the guest's name joined within the event ("?" without one).
export async function getSeatOccupancy(db: PgClient, eventId: number): Promise<SeatOccupantDto[]> {
  const rows = await db<{ table_id: number; seat: number; display_name: string | null }[]>`
    select a.table_id, a.seat, g.display_name
      from public.seat_assignment a
      left join public.guest g on g.id = a.guest_id and g.event_id = a.event_id
      where a.event_id = ${eventId}
      order by a.table_id, a.seat
  `.catch((error: unknown) => fail("odczytać rozsadzenia", errorMessage(error)));
  return rows.map((row) => ({ tableId: row.table_id, seat: row.seat, guestName: row.display_name ?? "?" }));
}

// SQLSTATEs of constraint violations: unique (a guest or seat twice, a pinned collision), foreign key (guest or table
// deleted meanwhile), check.
const CONFLICT_CODES = new Set(["23505", "23503", "23514"]);

export type ReplaceSeatingResult = { status: "replaced" } | { status: "conflict" };

export type SaveDraftResult = { status: "saved" } | { status: "invalid"; problems: string[] } | { status: "conflict" };

export type RestoreSnapshotResult =
  { status: "restored"; notice: string } | { status: "not-found" } | { status: "conflict" };

// The neighbour history (S-04): every pair of guests who sat next to each other in any published snapshot of the
// event, from the snapshot's own table geometry. One read each of the snapshots, their tables and their seats (no row
// cap: own-postgres dropped the paging around PostgREST's max_rows).
export async function getNeighbourHistory(db: PgClient, eventId: number): Promise<NeighbourHistoryDto> {
  const read = (error: unknown) => fail("odczytać historii", errorMessage(error));
  const snapshots = await db<{ id: number }[]>`
    select id from public.seating_snapshot where event_id = ${eventId} order by id
  `.catch(read);
  const snapshotIds = snapshots.map((row) => row.id);
  if (snapshotIds.length === 0) {
    return { snapshotCount: 0, pairs: [] };
  }

  const tableRows = await db<{ id: number; shape: string; seat_count: number }[]>`
    select id, shape, seat_count
      from public.seating_snapshot_table
      where snapshot_id = any(${snapshotIds})
      order by id
  `.catch(read);
  const tables: PairTable[] = [];
  for (const row of tableRows) {
    if (isTableShape(row.shape)) {
      tables.push({ key: row.id, shape: row.shape, seatCount: row.seat_count });
    }
  }

  const seatRows = await db<{ snapshot_table_id: number; seat: number; guest_id: number }[]>`
    select snapshot_table_id, seat, guest_id
      from public.seating_snapshot_seat
      where snapshot_id = any(${snapshotIds}) and guest_id is not null
      order by snapshot_table_id, seat
  `.catch(read);
  const seats: PairSeat[] = seatRows.map((row) => ({
    tableKey: row.snapshot_table_id,
    seat: row.seat,
    guestId: row.guest_id,
  }));

  // Snapshot table ids are unique across snapshots, so all tables can be paired at once.
  return {
    snapshotCount: snapshotIds.length,
    pairs: neighbourPairs(tables, seats).map(([a, b]) => [a, b]),
  };
}

// Replaces every non-pinned working row with `seats` in one transaction (replace_seating()). A constraint violation
// means the data changed since the rows were computed: nothing is written.
export async function replaceSeating(
  db: PgClient,
  eventId: number,
  seats: readonly DraftSeatDto[],
): Promise<ReplaceSeatingResult> {
  try {
    await rpcVoid(db, "replace_seating", {
      p_event_id: eventId,
      p_seats: json(seats.map((row) => ({ guest_id: row.guestId, table_id: row.tableId, seat: row.seat }))),
    });
    return { status: "replaced" };
  } catch (error) {
    if (CONFLICT_CODES.has(sqlState(error) ?? "") || errorMessage(error) === "SEAT_OUT_OF_RANGE") {
      return { status: "conflict" };
    }
    fail("zapisać projektu rozsadzenia", errorMessage(error));
  }
}

// Saves a drawn draft as the working arrangement (FR-009) after re-checking the hard rules against the current data
// (validateDraft). The TV keeps the latest snapshot until the organizer publishes.
// `locale`: the language of the problem lines.
export async function saveDraft(
  db: PgClient,
  eventId: number,
  seats: readonly DraftSeatDto[],
  locale: Locale = "pl",
): Promise<SaveDraftResult> {
  const [guestList, venue, assignments] = await Promise.all([
    getGuestList(db, eventId),
    getVenue(db, eventId),
    getAssignments(db, eventId),
  ]);
  const problems = validateDraft({ guestList, venue, assignments }, seats);
  if (problems.length > 0) {
    return { status: "invalid", problems: problems.map((problem) => describeDraftProblem(problem, locale)) };
  }
  const written = await replaceSeating(db, eventId, seats);
  return written.status === "replaced" ? { status: "saved" } : written;
}

// Puts a published snapshot back into the working arrangement (FR-010 "back to the previous arrangement", or
// discarding a draft): restoreSeats() rules, pinned rows kept; the organizer publishes it afterwards.
// `locale`: the language of the notice.
export async function restoreSnapshot(
  db: PgClient,
  eventId: number,
  snapshotId: number,
  locale: Locale = "pl",
): Promise<RestoreSnapshotResult> {
  const [snapshot, guestList, venue, assignments] = await Promise.all([
    getSnapshot(db, eventId, snapshotId),
    getGuestList(db, eventId),
    getVenue(db, eventId),
    getAssignments(db, eventId),
  ]);
  if (!snapshot) {
    return { status: "not-found" };
  }
  const { seats, unseated } = restoreSeats(snapshot, { guestList, venue, assignments });
  const written = await replaceSeating(db, eventId, seats);
  if (written.status === "conflict") {
    return written;
  }
  return { status: "restored", notice: describeRestore(snapshot.publishedAt, unseated, locale) };
}
