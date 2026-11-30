import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { PgClient } from "@/lib/postgres-client";
import {
  MAX_PLAN_BYTES,
  MAX_ROOMS,
  MAX_TABLES,
  addRoom,
  addTable,
  deleteRoom,
  deleteTable,
  getPlanImage,
  getVenue,
  renameRoom,
  savePlanImage,
  updateTable,
  type TableFields,
} from "@/lib/venue";
import type { RoomDto, TableDto } from "@/types";
import {
  TINY_PNG,
  createTestEvent,
  deleteTestPlan,
  deleteTestRooms,
  hasLocalDb,
  localPg,
  planExists,
  releaseTestEvent,
  testTag,
  type TestEvent,
} from "./helpers";

const UNKNOWN_ID = 999_999_999_999;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) {
      return false;
    }
  }
  return true;
}

// A PNG signature followed by every byte value, repeated up to `length` bytes (generated in memory).
function pngLikePayload(length: number): Uint8Array {
  const payload = new Uint8Array(length);
  for (let index = 0; index < length; index++) {
    payload[index] = (index * 7 + 92) % 256;
  }
  payload.set(TINY_PNG.subarray(0, 8));
  return payload;
}

describe.skipIf(!hasLocalDb)("venue service", () => {
  let db: PgClient;
  let event: TestEvent;
  // The plan is a singleton: its cases run only when no real plan exists before the suite.
  let planWasPresent = true;
  const tag = testTag();
  const createdRooms: number[] = [];

  beforeAll(async () => {
    db = localPg();
    event = await createTestEvent(db);
    planWasPresent = await planExists(db, event.id);
  });

  afterEach(async () => {
    await deleteTestRooms(db, createdRooms.splice(0));
  });

  afterAll(async () => {
    if (!planWasPresent) {
      await deleteTestPlan(db, event.id);
    }
    await releaseTestEvent(db, event);
  });

  async function room(name: string): Promise<RoomDto> {
    const result = await addRoom(localPg(), event.id, name);
    if (result.status !== "added") {
      throw new Error(`room ${name}: ${result.status}`);
    }
    createdRooms.push(result.room.id);
    return result.room;
  }

  function fields(roomId: number, name: string, extra: Partial<TableFields> = {}): TableFields {
    return { roomId, name, seatCount: 8, shape: "round", x: 0.5, y: 0.5, ...extra };
  }

  async function table(roomId: number, name: string, extra: Partial<TableFields> = {}): Promise<TableDto> {
    const result = await addTable(localPg(), event.id, fields(roomId, name, extra));
    if (result.status !== "added") {
      throw new Error(`table ${name}: ${result.status}`);
    }
    return result.table;
  }

  describe("rooms", () => {
    it("adds, renames and deletes a room", async () => {
      const added = await room(`  Sala   ${tag}  `);
      expect(added.name).toBe(`Sala ${tag}`);
      expect((await getVenue(localPg(), event.id)).rooms).toContainEqual(added);

      const renamed = await renameRoom(localPg(), event.id, added.id, `Ogród ${tag}`);
      expect(renamed).toEqual({ status: "renamed", room: { id: added.id, name: `Ogród ${tag}`, outline: null } });

      expect(await deleteRoom(localPg(), event.id, added.id)).toEqual({ status: "deleted", tablesDeleted: 0 });
      expect((await getVenue(localPg(), event.id)).rooms.map((r) => r.id)).not.toContain(added.id);
    });

    it("refuses a name that exists in another letter case or spacing", async () => {
      await room(`Sala ${tag}`);
      expect(await addRoom(localPg(), event.id, `SALA   ${tag.toUpperCase()}`)).toEqual({ status: "duplicate" });
      const other = await room(`Inna ${tag}`);
      expect(await renameRoom(localPg(), event.id, other.id, `sala ${tag}`)).toEqual({ status: "duplicate" });
    });

    it("refuses empty and too long names", async () => {
      expect(await addRoom(localPg(), event.id, "  ")).toEqual({ status: "invalid", reason: "empty" });
      expect(await addRoom(localPg(), event.id, "x".repeat(41))).toEqual({ status: "invalid", reason: "too-long" });
      const added = await room(`Sala ${tag}`);
      expect(await renameRoom(localPg(), event.id, added.id, "")).toEqual({ status: "invalid", reason: "empty" });
    });

    it("reports unknown rooms", async () => {
      expect(await renameRoom(localPg(), event.id, UNKNOWN_ID, "Nowa")).toEqual({ status: "not-found" });
      expect(await deleteRoom(localPg(), event.id, UNKNOWN_ID)).toEqual({ status: "not-found" });
    });

    it(`allows at most ${MAX_ROOMS} rooms`, async ({ skip }) => {
      const existing = (await getVenue(localPg(), event.id)).rooms.length;
      if (existing >= MAX_ROOMS) {
        skip();
      }
      for (let index = existing; index < MAX_ROOMS; index++) {
        await room(`Limit ${tag} ${index}`);
      }
      expect(await addRoom(localPg(), event.id, `Limit ${tag} extra`)).toEqual({
        status: "too-many",
        limit: MAX_ROOMS,
      });
    });
  });

  describe("tables", () => {
    it("adds a table with its pin and reads it back", async () => {
      const hall = await room(`Sala ${tag}`);
      const added = await table(hall.id, `  Okno   ${tag} `, {
        seatCount: 6,
        shape: "rectangular",
        x: 0.123456,
        y: 0.98765,
      });
      const expected: TableDto = {
        id: added.id,
        roomId: hall.id,
        name: `Okno ${tag}`,
        seatCount: 6,
        shape: "rectangular",
        x: 0.1235,
        y: 0.9877,
        rotation: 0,
      };
      expect(added).toEqual(expected);
      expect((await getVenue(localPg(), event.id)).tables).toContainEqual(expected);
    });

    it("keeps table names unique across rooms, regardless of letter case", async () => {
      const first = await room(`A ${tag}`);
      const second = await room(`B ${tag}`);
      await table(first.id, `Okno ${tag}`);
      expect(await addTable(localPg(), event.id, fields(second.id, `OKNO ${tag.toUpperCase()}`))).toEqual({
        status: "duplicate",
      });
    });

    it("refuses invalid fields", async () => {
      const hall = await room(`Sala ${tag}`);
      const invalid = (extra: Partial<TableFields>) =>
        addTable(localPg(), event.id, fields(hall.id, `T ${tag}`, extra));
      expect(await invalid({ seatCount: 1 })).toEqual({ status: "invalid", problem: { field: "seatCount" } });
      expect(await invalid({ seatCount: 31 })).toEqual({ status: "invalid", problem: { field: "seatCount" } });
      expect(await invalid({ x: -0.1 })).toEqual({ status: "invalid", problem: { field: "position" } });
      expect(await invalid({ y: 1.1 })).toEqual({ status: "invalid", problem: { field: "position" } });
      expect(await invalid({ x: Number.NaN })).toEqual({ status: "invalid", problem: { field: "position" } });
      expect(await invalid({ name: " " })).toEqual({
        status: "invalid",
        problem: { field: "name", reason: "empty" },
      });
      expect((await getVenue(localPg(), event.id)).tables.filter((t) => t.roomId === hall.id)).toEqual([]);
    });

    it("refuses an unknown room", async () => {
      expect(await addTable(localPg(), event.id, fields(UNKNOWN_ID, `T ${tag}`))).toEqual({ status: "room-not-found" });
    });

    it("updates every field", async () => {
      const first = await room(`A ${tag}`);
      const second = await room(`B ${tag}`);
      const added = await table(first.id, `T ${tag}`);
      const result = await updateTable(localPg(), event.id, added.id, {
        roomId: second.id,
        name: `Kominek ${tag}`,
        seatCount: 12,
        shape: "rectangular",
        x: 0.25,
        y: 0.75,
      });
      expect(result).toEqual({
        status: "updated",
        table: {
          id: added.id,
          roomId: second.id,
          name: `Kominek ${tag}`,
          seatCount: 12,
          shape: "rectangular",
          x: 0.25,
          y: 0.75,
          rotation: 0,
        },
      });
    });

    it("reports edit problems", async () => {
      const hall = await room(`Sala ${tag}`);
      const first = await table(hall.id, `T1 ${tag}`);
      await table(hall.id, `T2 ${tag}`);
      expect(await updateTable(localPg(), event.id, first.id, { name: `t2 ${tag}` })).toEqual({ status: "duplicate" });
      expect(await updateTable(localPg(), event.id, first.id, { roomId: UNKNOWN_ID })).toEqual({
        status: "room-not-found",
      });
      expect(await updateTable(localPg(), event.id, first.id, { x: 0.3 })).toEqual({
        status: "invalid",
        problem: { field: "position" },
      });
      expect(await updateTable(localPg(), event.id, first.id, { seatCount: 0 })).toEqual({
        status: "invalid",
        problem: { field: "seatCount" },
      });
      expect(await updateTable(localPg(), event.id, UNKNOWN_ID, { seatCount: 4 })).toEqual({ status: "not-found" });
    });

    it("deletes a table", async () => {
      const hall = await room(`Sala ${tag}`);
      const added = await table(hall.id, `T ${tag}`);
      expect(await deleteTable(localPg(), event.id, added.id)).toEqual({ status: "deleted" });
      expect(await deleteTable(localPg(), event.id, added.id)).toEqual({ status: "not-found" });
    });

    it("deletes a room together with its tables", async () => {
      const hall = await room(`Sala ${tag}`);
      const one = await table(hall.id, `T1 ${tag}`);
      const two = await table(hall.id, `T2 ${tag}`);
      expect(await deleteRoom(localPg(), event.id, hall.id)).toEqual({ status: "deleted", tablesDeleted: 2 });
      const ids = (await getVenue(localPg(), event.id)).tables.map((t) => t.id);
      expect(ids).not.toContain(one.id);
      expect(ids).not.toContain(two.id);
    });

    it("orders tables by room, then by name with numbers by value", async () => {
      const first = await room(`A ${tag}`);
      const second = await room(`B ${tag}`);
      await table(second.id, `S${tag} 1`);
      await table(first.id, `S${tag} 10`);
      await table(first.id, `S${tag} 2`);
      const names = (await getVenue(localPg(), event.id)).tables
        .filter((t) => t.roomId === first.id || t.roomId === second.id)
        .map((t) => t.name);
      expect(names).toEqual([`S${tag} 2`, `S${tag} 10`, `S${tag} 1`]);
    });

    it(`allows at most ${MAX_TABLES} tables`, async ({ skip }) => {
      const existing = (await getVenue(localPg(), event.id)).tables.length;
      if (existing >= MAX_TABLES) {
        skip();
      }
      const hall = await room(`Limit ${tag}`);
      const rows = Array.from({ length: MAX_TABLES - existing }, (_, index) => ({
        event_id: event.id,
        room_id: hall.id,
        name: `L${tag} ${index}`,
        seat_count: 4,
        shape: "round",
        pos_x: 0.5,
        pos_y: 0.5,
      }));
      await db`
        insert into public.venue_table
        ${db(rows, "event_id", "room_id", "name", "seat_count", "shape", "pos_x", "pos_y")}
      `;
      expect(await addTable(localPg(), event.id, fields(hall.id, `L${tag} extra`))).toEqual({
        status: "too-many",
        limit: MAX_TABLES,
      });
    });
  });

  describe("plan image", () => {
    it("starts without a plan", async ({ skip }) => {
      if (planWasPresent) {
        skip();
      }
      expect((await getVenue(localPg(), event.id)).plan).toBeNull();
      expect(await getPlanImage(localPg(), event.id)).toBeNull();
    });

    it("stores a tiny PNG byte for byte, including 0x00, 0x5C and 0xFF", async ({ skip }) => {
      if (planWasPresent) {
        skip();
      }
      const bytes = new Uint8Array([...TINY_PNG, 0x00, 0x5c, 0xff]);
      const saved = await savePlanImage(localPg(), event.id, bytes);
      expect(saved.status).toBe("saved");
      const image = await getPlanImage(localPg(), event.id);
      expect(image?.mimeType).toBe("image/png");
      expect(image && sameBytes(image.bytes, bytes)).toBe(true);
      expect((await getVenue(localPg(), event.id)).plan).toEqual({
        mimeType: "image/png",
        byteSize: bytes.length,
        version: image?.version,
      });
    });

    it("stores exactly 4 MB byte for byte and keeps the image out of the venue answer", async ({ skip }) => {
      if (planWasPresent) {
        skip();
      }
      const bytes = pngLikePayload(MAX_PLAN_BYTES);
      expect(await savePlanImage(localPg(), event.id, bytes)).toMatchObject({
        status: "saved",
        plan: { byteSize: MAX_PLAN_BYTES },
      });
      const image = await getPlanImage(localPg(), event.id);
      expect(image && sameBytes(image.bytes, bytes)).toBe(true);
      expect(JSON.stringify(await getVenue(localPg(), event.id)).length).toBeLessThan(20_000);
    });

    it("refuses more than 4 MB and anything that is not PNG, JPEG or WebP", async ({ skip }) => {
      if (planWasPresent) {
        skip();
      }
      const before = await getVenue(localPg(), event.id);
      expect(await savePlanImage(localPg(), event.id, pngLikePayload(MAX_PLAN_BYTES + 1))).toEqual({
        status: "too-large",
        limit: MAX_PLAN_BYTES,
      });
      for (const text of ["GIF89a", "<svg></svg>", "<!doctype html>", ""]) {
        expect(await savePlanImage(localPg(), event.id, new TextEncoder().encode(text))).toEqual({
          status: "unsupported-type",
        });
      }
      expect((await getVenue(localPg(), event.id)).plan).toEqual(before.plan);
    });

    it("replaces the plan with a new version and keeps tables and their pins", async ({ skip }) => {
      if (planWasPresent) {
        skip();
      }
      await savePlanImage(localPg(), event.id, TINY_PNG);
      const first = (await getVenue(localPg(), event.id)).plan;
      const hall = await room(`Sala ${tag}`);
      const pinned = await table(hall.id, `T ${tag}`, { x: 0.1, y: 0.9 });
      await new Promise((resolve) => setTimeout(resolve, 5));

      const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
      const replaced = await savePlanImage(localPg(), event.id, jpeg);
      expect(replaced).toMatchObject({ status: "saved", plan: { mimeType: "image/jpeg", byteSize: jpeg.length } });
      const venue = await getVenue(localPg(), event.id);
      expect(venue.plan?.version).not.toBe(first?.version);
      expect(venue.tables).toContainEqual(pinned);
    });
  });
});
