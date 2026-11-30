import type { Database } from "@/db/database.types";
import type { PgClient } from "@/lib/postgres-client";
import { errorMessage, json, maybeOne, one, rpcVoid, sqlState } from "@/lib/sql";
import type {
  PlanImageType,
  RoomDto,
  RoomOutline,
  TableDto,
  VenueDto,
  VenuePlanDto,
  VenuePlanRow,
  VenueRoomRow,
  VenueTableRow,
} from "@/types";
import { MAX_PLAN_BYTES, base64ToBytes, bytesToBase64, isPlanImageType, sniffImageType } from "./image";
import {
  DEFAULT_CHAIR_PITCH,
  MAX_ROOMS,
  MAX_TABLES,
  compareTableNames,
  isTableShape,
  isValidChairPitch,
  isValidOutline,
  normalizeRotation,
  normalizeVenueName,
  roundChairPitch,
  roundFraction,
  roundOutline,
  validateRoomName,
  validateTableFields,
  type TableFieldProblem,
  type TableFields,
  type VenueNameProblem,
} from "./rules";

// Venue plan image, rooms and tables (PRD FR-005, FR-006) of one event. Functions take the client and the event id
// as parameters (no `astro:*`), so they are tested against the local DB; every read and write is limited to that event
// (multi-tenant-events), and a room of another event is „room not found” (composite foreign key). DB errors always throw; expected
// outcomes (not found, duplicate name, limits, invalid fields) come back as status unions.
//
// The image (base64) is read only by getPlanImage(); every other query selects plan metadata only.

const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";
const ROOM_FOREIGN_KEY = "venue_table_room_id_fkey";

type PlanMetadata = Pick<VenuePlanRow, "mime_type" | "byte_size" | "updated_at">;
export type PlanColumns = Pick<VenuePlanRow, "mime_type" | "byte_size" | "updated_at" | "chair_pitch">;
export type RoomColumns = Pick<VenueRoomRow, "id" | "name" | "outline_x" | "outline_y" | "outline_w" | "outline_h">;
export type TableColumns = Pick<
  VenueTableRow,
  "id" | "room_id" | "name" | "seat_count" | "shape" | "pos_x" | "pos_y" | "rotation"
>;
type TableUpdate = Database["public"]["Tables"]["venue_table"]["Update"];
type RoomUpdate = Database["public"]["Tables"]["venue_room"]["Update"];

export type SavePlanResult =
  { status: "saved"; plan: VenuePlanDto } | { status: "too-large"; limit: number } | { status: "unsupported-type" };

export interface PlanImage {
  mimeType: PlanImageType;
  bytes: Uint8Array<ArrayBuffer>;
  version: number;
}

export type AddRoomResult =
  | { status: "added"; room: RoomDto }
  | { status: "invalid"; reason: VenueNameProblem }
  | { status: "duplicate" }
  | { status: "too-many"; limit: number };

export type RenameRoomResult =
  | { status: "renamed"; room: RoomDto }
  | { status: "invalid"; reason: VenueNameProblem }
  | { status: "duplicate" }
  | { status: "not-found" };

// A room edit: a new name and/or a new outline (null clears it).
export interface RoomPatch {
  name?: string;
  outline?: RoomOutline | null;
}

export type UpdateRoomResult =
  | { status: "updated"; room: RoomDto }
  | { status: "invalid"; reason: VenueNameProblem }
  | { status: "invalid-outline" }
  | { status: "duplicate" }
  | { status: "not-found" };

export type SetChairPitchResult = { status: "updated" } | { status: "invalid" } | { status: "no-plan" };

// An accepted drawing proposal (venue-drawing phase 4): existing tables moved/rotated, rooms outlined (null clears),
// new tables added, and the pitch (null = unchanged).
export interface VenueLayout {
  tables: { id: number; x: number; y: number; rotation: number }[];
  newTables: (Omit<TableFields, "rotation"> & { rotation: number })[];
  rooms: { id: number; outline: RoomOutline | null }[];
  chairPitch: number | null;
}

export type ApplyVenueLayoutResult =
  | { status: "applied" }
  | { status: "invalid"; problem: TableFieldProblem | "outline" | "chairPitch" }
  | { status: "table-not-found" }
  | { status: "room-not-found" }
  | { status: "duplicate" }
  | { status: "too-many"; limit: number }
  | { status: "no-plan" };

export type DeleteRoomResult = { status: "deleted"; tablesDeleted: number } | { status: "not-found" };

export type AddTableResult =
  | { status: "added"; table: TableDto }
  | { status: "invalid"; problem: TableFieldProblem }
  | { status: "duplicate" }
  | { status: "room-not-found" }
  | { status: "too-many"; limit: number };

export type UpdateTableResult =
  | { status: "updated"; table: TableDto }
  | { status: "invalid"; problem: TableFieldProblem }
  | { status: "duplicate" }
  | { status: "room-not-found" }
  | { status: "not-found" };

export type DeleteTableResult = { status: "deleted" } | { status: "not-found" };

export type TablePatch = Partial<TableFields>;

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

function toPlanDto(row: PlanMetadata): VenuePlanDto {
  if (!isPlanImageType(row.mime_type)) {
    fail("odczytać planu", `nieznany typ obrazu ${row.mime_type}`);
  }
  return { mimeType: row.mime_type, byteSize: row.byte_size, version: Date.parse(row.updated_at) };
}

function toRoomDto(row: RoomColumns): RoomDto {
  const { outline_x: x, outline_y: y, outline_w: width, outline_h: height } = row;
  const outline = x !== null && y !== null && width !== null && height !== null ? { x, y, width, height } : null;
  return { id: row.id, name: row.name, outline };
}

function toTableDto(row: TableColumns): TableDto {
  if (!isTableShape(row.shape)) {
    fail("odczytać stolika", `nieznany typ stolika ${row.shape}`);
  }
  return {
    id: row.id,
    roomId: row.room_id,
    name: row.name,
    seatCount: row.seat_count,
    shape: row.shape,
    x: row.pos_x,
    y: row.pos_y,
    rotation: row.rotation,
  };
}

// The venue from its three reads: rooms in the order given (creation order), tables ordered by their room and then by
// name („Stolik 2” < „Stolik 10”). Pure; also used by the temporary supabase-js reader (legacy-supabase.ts).
export function toVenueDto(
  plan: PlanColumns | null,
  rooms: readonly RoomColumns[],
  tables: readonly TableColumns[],
): VenueDto {
  const roomOrder = new Map(rooms.map((room, index) => [room.id, index]));
  const sortedTables = tables
    .map(toTableDto)
    .sort(
      (a, b) =>
        (roomOrder.get(a.roomId) ?? 0) - (roomOrder.get(b.roomId) ?? 0) ||
        compareTableNames(a.name, b.name) ||
        a.id - b.id,
    );

  return {
    plan: plan ? toPlanDto(plan) : null,
    rooms: rooms.map(toRoomDto),
    tables: sortedTables,
    chairPitch: plan?.chair_pitch ?? DEFAULT_CHAIR_PITCH,
  };
}

// Plan metadata, rooms in creation order, tables ordered by their room and then by name („Stolik 2” < „Stolik 10”).
export async function getVenue(db: PgClient, eventId: number): Promise<VenueDto> {
  const [plan, rooms, tables] = await Promise.all([
    db<PlanColumns[]>`
      select mime_type, byte_size, updated_at, chair_pitch from public.venue_plan where event_id = ${eventId}
    `
      .then(maybeOne)
      .catch((error: unknown) => fail("odczytać planu", errorMessage(error))),
    db<RoomColumns[]>`
      select id, name, outline_x, outline_y, outline_w, outline_h
        from public.venue_room
        where event_id = ${eventId}
        order by id
    `.catch((error: unknown) => fail("odczytać sal", errorMessage(error))),
    db<TableColumns[]>`
      select id, room_id, name, seat_count, shape, pos_x, pos_y, rotation
        from public.venue_table
        where event_id = ${eventId}
    `.catch((error: unknown) => fail("odczytać stolików", errorMessage(error))),
  ]);
  return toVenueDto(plan, rooms, tables);
}

// The stored image with its sniffed type, or null before the first upload.
export async function getPlanImage(db: PgClient, eventId: number): Promise<PlanImage | null> {
  const data = await db<{ mime_type: string; image_base64: string; updated_at: string }[]>`
    select mime_type, image_base64, updated_at from public.venue_plan where event_id = ${eventId}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać planu", errorMessage(error)));
  if (!data) {
    return null;
  }
  if (!isPlanImageType(data.mime_type)) {
    fail("odczytać planu", `nieznany typ obrazu ${data.mime_type}`);
  }
  return { mimeType: data.mime_type, bytes: base64ToBytes(data.image_base64), version: Date.parse(data.updated_at) };
}

// Uploads or replaces the plan. The type comes from the magic bytes; tables and their pins are untouched.
export async function savePlanImage(db: PgClient, eventId: number, bytes: Uint8Array): Promise<SavePlanResult> {
  if (bytes.length > MAX_PLAN_BYTES) {
    return { status: "too-large", limit: MAX_PLAN_BYTES };
  }
  const mimeType = sniffImageType(bytes);
  if (!mimeType) {
    return { status: "unsupported-type" };
  }
  const row = {
    event_id: eventId,
    mime_type: mimeType,
    byte_size: bytes.length,
    image_base64: bytesToBase64(bytes),
    updated_at: new Date().toISOString(),
  };
  // Only the sent columns change on a replace: the chair pitch stays.
  const data = await db<PlanColumns[]>`
    insert into public.venue_plan ${db(row)}
      on conflict (event_id) do update set
        mime_type = excluded.mime_type,
        byte_size = excluded.byte_size,
        image_base64 = excluded.image_base64,
        updated_at = excluded.updated_at
      returning mime_type, byte_size, updated_at, chair_pitch
  `
    .then(one)
    .catch((error: unknown) => fail("zapisać planu", errorMessage(error)));
  return { status: "saved", plan: toPlanDto(data) };
}

async function countRows(
  db: PgClient,
  eventId: number,
  table: "venue_room" | "venue_table",
  action: string,
): Promise<number> {
  const data = await db<{ count: number }[]>`
    select count(*) as count from public.${db(table)} where event_id = ${eventId}
  `
    .then(one)
    .catch((error: unknown) => fail(action, errorMessage(error)));
  return data.count;
}

export async function addRoom(db: PgClient, eventId: number, rawName: string): Promise<AddRoomResult> {
  const name = normalizeVenueName(rawName);
  const reason = validateRoomName(name);
  if (reason) {
    return { status: "invalid", reason };
  }
  if ((await countRows(db, eventId, "venue_room", "policzyć sal")) >= MAX_ROOMS) {
    return { status: "too-many", limit: MAX_ROOMS };
  }
  const data = await db<RoomColumns[]>`
    insert into public.venue_room (event_id, name) values (${eventId}, ${name})
      returning id, name, outline_x, outline_y, outline_w, outline_h
  `
    .then(one)
    .catch((error: unknown) => {
      if (sqlState(error) === UNIQUE_VIOLATION) {
        return { status: "duplicate" } as const;
      }
      fail("dodać sali", errorMessage(error));
    });
  if ("status" in data) {
    return data;
  }
  return { status: "added", room: toRoomDto(data) };
}

export async function renameRoom(
  db: PgClient,
  eventId: number,
  id: number,
  rawName: string,
): Promise<RenameRoomResult> {
  const result = await updateRoom(db, eventId, id, { name: rawName });
  return result.status === "updated"
    ? { status: "renamed", room: result.room }
    : result.status === "invalid-outline"
      ? fail("zmienić nazwy sali", "nieoczekiwany kontur")
      : result;
}

function outlineColumns(outline: RoomOutline | null): RoomUpdate {
  if (outline === null) {
    return { outline_x: null, outline_y: null, outline_w: null, outline_h: null };
  }
  const rounded = roundOutline(outline);
  return { outline_x: rounded.x, outline_y: rounded.y, outline_w: rounded.width, outline_h: rounded.height };
}

// Renames a room and/or sets its outline (null clears it). Neither touches its tables or anyone's seat.
export async function updateRoom(
  db: PgClient,
  eventId: number,
  id: number,
  patch: RoomPatch,
): Promise<UpdateRoomResult> {
  const update: RoomUpdate = {};
  if (patch.name !== undefined) {
    const name = normalizeVenueName(patch.name);
    const reason = validateRoomName(name);
    if (reason) {
      return { status: "invalid", reason };
    }
    update.name = name;
  }
  if (patch.outline !== undefined) {
    if (patch.outline !== null && !isValidOutline(patch.outline)) {
      return { status: "invalid-outline" };
    }
    Object.assign(update, outlineColumns(patch.outline));
  }
  const query =
    Object.keys(update).length > 0
      ? db<RoomColumns[]>`
          update public.venue_room set ${db(update)}
            where id = ${id} and event_id = ${eventId}
            returning id, name, outline_x, outline_y, outline_w, outline_h
        `
      : db<RoomColumns[]>`
          select id, name, outline_x, outline_y, outline_w, outline_h
            from public.venue_room
            where id = ${id} and event_id = ${eventId}
        `;
  const data = await query.then(maybeOne).catch((error: unknown) => {
    if (sqlState(error) === UNIQUE_VIOLATION) {
      return { status: "duplicate" } as const;
    }
    fail("zmienić sali", errorMessage(error));
  });
  if (data && "status" in data) {
    return data;
  }
  return data ? { status: "updated", room: toRoomDto(data) } : { status: "not-found" };
}

// The venue-wide chair pitch; it lives with the plan, so there must be one.
export async function setChairPitch(db: PgClient, eventId: number, pitch: number): Promise<SetChairPitchResult> {
  if (!isValidChairPitch(pitch)) {
    return { status: "invalid" };
  }
  const data = await db`
    update public.venue_plan set chair_pitch = ${roundChairPitch(pitch)} where event_id = ${eventId} returning event_id
  `.catch((error: unknown) => fail("zmienić skali", errorMessage(error)));
  return data.length > 0 ? { status: "updated" } : { status: "no-plan" };
}

// Deletes a room together with its tables (FK on delete cascade); S-03 seat assignments at them go too.
export async function deleteRoom(db: PgClient, eventId: number, id: number): Promise<DeleteRoomResult> {
  const counted = await db<{ count: number }[]>`
    select count(*) as count from public.venue_table where room_id = ${id} and event_id = ${eventId}
  `
    .then(one)
    .catch((error: unknown) => fail("policzyć stolików", errorMessage(error)));
  const data = await db`
    delete from public.venue_room where id = ${id} and event_id = ${eventId} returning id
  `.catch((error: unknown) => fail("usunąć sali", errorMessage(error)));
  return data.length > 0 ? { status: "deleted", tablesDeleted: counted.count } : { status: "not-found" };
}

// Names normalized; positions rounded to 4 decimals (after validation).
function toTableUpdate(fields: TablePatch): TableUpdate {
  const update: TableUpdate = {};
  if (fields.roomId !== undefined) {
    update.room_id = fields.roomId;
  }
  if (fields.name !== undefined) {
    update.name = fields.name;
  }
  if (fields.seatCount !== undefined) {
    update.seat_count = fields.seatCount;
  }
  if (fields.shape !== undefined) {
    update.shape = fields.shape;
  }
  if (fields.x !== undefined && fields.y !== undefined) {
    update.pos_x = roundFraction(fields.x);
    update.pos_y = roundFraction(fields.y);
  }
  if (fields.rotation !== undefined) {
    update.rotation = normalizeRotation(fields.rotation);
  }
  return update;
}

function normalizeName<T extends TablePatch>(fields: T): T {
  return fields.name === undefined ? fields : { ...fields, name: normalizeVenueName(fields.name) };
}

type TableWriteError = { status: "duplicate" } | { status: "room-not-found" };

function tableWriteError(error: unknown, action: string): TableWriteError {
  const code = sqlState(error);
  if (code === UNIQUE_VIOLATION) {
    return { status: "duplicate" };
  }
  if (code === FOREIGN_KEY_VIOLATION && errorMessage(error).includes(ROOM_FOREIGN_KEY)) {
    return { status: "room-not-found" };
  }
  fail(action, errorMessage(error));
}

export async function addTable(db: PgClient, eventId: number, input: TableFields): Promise<AddTableResult> {
  const fields = normalizeName(input);
  const problem = validateTableFields(fields);
  if (problem) {
    return { status: "invalid", problem };
  }
  if ((await countRows(db, eventId, "venue_table", "policzyć stolików")) >= MAX_TABLES) {
    return { status: "too-many", limit: MAX_TABLES };
  }
  const row = {
    event_id: eventId,
    room_id: fields.roomId,
    name: fields.name,
    seat_count: fields.seatCount,
    shape: fields.shape,
    pos_x: roundFraction(fields.x),
    pos_y: roundFraction(fields.y),
    rotation: normalizeRotation(fields.rotation ?? 0),
  };
  const data = await db<TableColumns[]>`
    insert into public.venue_table ${db(row)}
      returning id, room_id, name, seat_count, shape, pos_x, pos_y, rotation
  `
    .then(one)
    .catch((error: unknown) => tableWriteError(error, "dodać stolika"));
  if ("status" in data) {
    return data;
  }
  return { status: "added", table: toTableDto(data) };
}

// Changes any of a table's fields (the pin needs x and y together). Seating rules for seat-count changes and
// deletions belong to S-03 (see the venue migration).
export async function updateTable(
  db: PgClient,
  eventId: number,
  id: number,
  patch: TablePatch,
): Promise<UpdateTableResult> {
  const fields = normalizeName(patch);
  const problem = validateTableFields(fields);
  if (problem) {
    return { status: "invalid", problem };
  }
  const update = toTableUpdate(fields);
  const query =
    Object.keys(update).length > 0
      ? db<TableColumns[]>`
          update public.venue_table set ${db(update)}
            where id = ${id} and event_id = ${eventId}
            returning id, room_id, name, seat_count, shape, pos_x, pos_y, rotation
        `
      : db<TableColumns[]>`
          select id, room_id, name, seat_count, shape, pos_x, pos_y, rotation
            from public.venue_table
            where id = ${id} and event_id = ${eventId}
        `;
  const data = await query.then(maybeOne).catch((error: unknown) => tableWriteError(error, "zmienić stolika"));
  if (data && "status" in data) {
    return data;
  }
  return data ? { status: "updated", table: toTableDto(data) } : { status: "not-found" };
}

export async function deleteTable(db: PgClient, eventId: number, id: number): Promise<DeleteTableResult> {
  const data = await db`
    delete from public.venue_table where id = ${id} and event_id = ${eventId} returning id
  `.catch((error: unknown) => fail("usunąć stolika", errorMessage(error)));
  return data.length > 0 ? { status: "deleted" } : { status: "not-found" };
}

const LAYOUT_ERRORS: Record<string, ApplyVenueLayoutResult> = {
  TABLE_NOT_FOUND: { status: "table-not-found" },
  ROOM_NOT_FOUND: { status: "room-not-found" },
  DUPLICATE_NAME: { status: "duplicate" },
  TOO_MANY_TABLES: { status: "too-many", limit: MAX_TABLES },
  NO_PLAN: { status: "no-plan" },
};

// Writes an accepted drawing proposal in one transaction (DB function apply_venue_layout): existing tables only move
// and turn, so their seat assignments and pins stay; nothing is deleted. Any problem → nothing is written.
export async function applyVenueLayout(
  db: PgClient,
  eventId: number,
  layout: VenueLayout,
): Promise<ApplyVenueLayoutResult> {
  const newTables = layout.newTables.map((table) => ({ ...normalizeName(table) }));
  for (const table of [...layout.tables.map((t) => ({ x: t.x, y: t.y, rotation: t.rotation })), ...newTables]) {
    const problem = validateTableFields(table);
    if (problem) {
      return { status: "invalid", problem };
    }
  }
  if (layout.rooms.some((room) => room.outline !== null && !isValidOutline(room.outline))) {
    return { status: "invalid", problem: "outline" };
  }
  if (layout.chairPitch !== null && !isValidChairPitch(layout.chairPitch)) {
    return { status: "invalid", problem: "chairPitch" };
  }
  const payload = {
    tables: layout.tables.map((table) => ({
      id: table.id,
      x: roundFraction(table.x),
      y: roundFraction(table.y),
      rotation: normalizeRotation(table.rotation),
    })),
    newTables: newTables.map((table) => ({
      roomId: table.roomId,
      name: table.name,
      seatCount: table.seatCount,
      shape: table.shape,
      x: roundFraction(table.x),
      y: roundFraction(table.y),
      rotation: normalizeRotation(table.rotation),
    })),
    rooms: layout.rooms.map((room) => {
      if (room.outline === null) {
        return { id: room.id, outline: null };
      }
      const { x, y, width, height } = roundOutline(room.outline);
      return { id: room.id, outline: { x, y, width, height } };
    }),
    chairPitch: layout.chairPitch === null ? null : roundChairPitch(layout.chairPitch),
  };
  try {
    await rpcVoid(db, "apply_venue_layout", {
      p_event_id: eventId,
      p_layout: json(payload),
      p_max_tables: MAX_TABLES,
    });
  } catch (error) {
    const known = LAYOUT_ERRORS[errorMessage(error)] as ApplyVenueLayoutResult | undefined;
    if (known) {
      return known;
    }
    if (sqlState(error) === UNIQUE_VIOLATION) {
      return { status: "duplicate" };
    }
    fail("zapisać układu sali", errorMessage(error));
  }
  return { status: "applied" };
}
