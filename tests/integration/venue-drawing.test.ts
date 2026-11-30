import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { getGuestState } from "@/lib/guest-links";
import {
  getAssignments,
  getSeatingBoard,
  getSnapshot,
  getTvSeating,
  publishSeating,
  seatGuest,
  setPinned,
} from "@/lib/seating";
import type { DbClient } from "@/lib/supabase-client";
import {
  DEFAULT_CHAIR_PITCH,
  MAX_TABLES,
  applyVenueLayout,
  getVenue,
  savePlanImage,
  setChairPitch,
  updateRoom,
  updateTable,
} from "@/lib/venue";
import { createMockLayoutProvider, proposeVenueLayout, type VenueVisionProvider } from "@/lib/venue-ai";
import type { SeatingSnapshot } from "@/types";
import {
  createTestEvent,
  TINY_PNG,
  cleanupTestSeating,
  createTestSeating,
  deleteTestPlan,
  deleteTestSnapshots,
  hasLocalDb,
  localDb,
  localPg,
  planExists,
  releaseTestEvent,
  testTag,
  type TestEvent,
  type TestSeating,
} from "./helpers";

const UNKNOWN_ID = 999_999_999_999;
const OUTLINE = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };

// venue-drawing: rotations, room outlines and the chair pitch reach the snapshot, the TV and the guest's drawing;
// apply_venue_layout() writes a proposal in place and atomically, and never deletes.
describe.skipIf(!hasLocalDb)("venue drawing", () => {
  let db: DbClient;
  let event: TestEvent;
  let seating: TestSeating | null = null;
  const createdSnapshots: number[] = [];

  beforeAll(async () => {
    db = localDb();
    event = await createTestEvent(db);
  });

  afterEach(async () => {
    await deleteTestSnapshots(db, createdSnapshots.splice(0));
    await cleanupTestSeating(db, seating);
    seating = null;
  });

  afterAll(async () => {
    await releaseTestEvent(db, event);
  });

  async function setup() {
    const tag = testTag();
    seating = await createTestSeating(
      db,
      event.id,
      tag,
      [
        { seatCount: 8, shape: "round" },
        { seatCount: 6, shape: "rectangular" },
      ],
      3,
    );
    return { tag, s: seating };
  }

  async function publish(): Promise<number> {
    const result = await publishSeating(localPg(), event.id);
    if (result.status === "published") {
      createdSnapshots.push(result.snapshotId);
    }
    return result.snapshotId;
  }

  async function snapshot(id: number): Promise<SeatingSnapshot> {
    const found = await getSnapshot(localPg(), event.id, id);
    if (!found) {
      throw new Error(`no snapshot ${id}`);
    }
    return found;
  }

  it("publishes rotations, the pitch and outlined rooms, and shows them on the TV and the guest's drawing", async () => {
    const { s } = await setup();
    const [t1, t2] = s.tableIds;
    expect((await updateTable(localPg(), event.id, t2, { rotation: -90 })).status).toBe("updated");
    expect((await updateRoom(localPg(), event.id, s.roomId, { outline: OUTLINE })).status).toBe("updated");
    await seatGuest(localPg(), event.id, s.guestIds[0], t1, 1);
    await seatGuest(localPg(), event.id, s.guestIds[1], t1, 2);

    const venue = await getVenue(localPg(), event.id);
    expect(venue.tables.find((table) => table.id === t2)?.rotation).toBe(270);
    expect(venue.rooms.find((room) => room.id === s.roomId)?.outline).toEqual(OUTLINE);

    const snap = await snapshot(await publish());
    expect(snap.tables.find((table) => table.tableId === t2)?.rotation).toBe(270);
    expect(snap.chairPitch).toBe(venue.chairPitch);
    expect(snap.rooms).toContainEqual({ name: `Sala ${s.tableNames[0].split(" ")[1]}`, ...OUTLINE });
    expect((await getSeatingBoard(localPg(), event.id)).upToDate).toBe(true);

    const tv = await getTvSeating(localPg(), event.id);
    expect(tv.tables.find((table) => table.name === s.tableNames[1])?.rotation).toBe(270);
    expect(tv.rooms.map((room) => room.name)).toContain(`Sala ${s.tableNames[0].split(" ")[1]}`);

    const state = await getGuestState(db, localPg(), event.id, { id: s.guestIds[0], displayName: s.guestNames[0] });
    expect(state.status).toBe("seated");
    expect(state.drawing?.tables.find((table) => table.name === s.tableNames[1])).toMatchObject({
      shape: "rectangular",
      seatCount: 6,
      rotation: 270,
    });
    // guest-venue-names: every table carries the published names at its chairs, exactly what the TV shows for it —
    // never ids or keys.
    for (const table of tv.tables) {
      expect(state.drawing?.tables.find((drawn) => drawn.name === table.name)?.seats).toEqual(table.seats);
    }
    expect(state.drawing?.tables.find((table) => table.name === s.tableNames[0])?.seats).toEqual([
      { seat: 1, name: s.guestNames[0] },
      { seat: 2, name: s.guestNames[1] },
    ]);
    const json = JSON.stringify(state.drawing);
    expect(json).not.toMatch(/guestId|tableId|access_key|key|"id"/);

    // Any drawing change is an unpublished change.
    await updateTable(localPg(), event.id, t2, { rotation: 0 });
    expect((await getSeatingBoard(localPg(), event.id)).upToDate).toBe(false);
    await publish();
    await updateRoom(localPg(), event.id, s.roomId, { outline: null });
    expect((await getSeatingBoard(localPg(), event.id)).upToDate).toBe(false);
  });

  it("reads a snapshot published before the drawing as the defaults, so an untouched board stays up to date", async () => {
    await setup();
    const venue = await getVenue(localPg(), event.id);
    const id = await publish();
    // What the migration leaves on older snapshots: no pitch, no rotations, no rooms.
    const nulled = await db.from("seating_snapshot").update({ chair_pitch: null }).eq("id", id);
    expect(nulled.error).toBeNull();
    const tables = await db.from("seating_snapshot_table").update({ rotation: null }).eq("snapshot_id", id);
    expect(tables.error).toBeNull();
    const rooms = await db.from("seating_snapshot_room").delete().eq("snapshot_id", id);
    expect(rooms.error).toBeNull();

    const snap = await snapshot(id);
    expect(snap.chairPitch).toBe(DEFAULT_CHAIR_PITCH);
    expect(snap.rooms).toEqual([]);
    expect(snap.tables.every((table) => table.rotation === 0)).toBe(true);

    const untouched =
      venue.chairPitch === DEFAULT_CHAIR_PITCH &&
      venue.rooms.every((room) => room.outline === null) &&
      venue.tables.every((table) => table.rotation === 0);
    // Only meaningful on a venue that was never drawn (fresh DB, demo data); a drawn local venue skips this check.
    if (untouched) {
      expect((await getSeatingBoard(localPg(), event.id)).upToDate).toBe(true);
    }
  });

  it("applies a layout in place: tables move and turn, seats and pins stay, new tables are added", async () => {
    const { tag, s } = await setup();
    const [t1, t2] = s.tableIds;
    const [g1, g2] = s.guestIds;
    await seatGuest(localPg(), event.id, g1, t1, 3);
    await setPinned(localPg(), event.id, g1, true);
    await seatGuest(localPg(), event.id, g2, t2, 4);
    const before = await getAssignments(localPg(), event.id);
    const tableCount = (await getVenue(localPg(), event.id)).tables.length;
    const originalPitch = (await getVenue(localPg(), event.id)).chairPitch;
    const hasPlan = await planExists(db, event.id);

    const result = await applyVenueLayout(localPg(), event.id, {
      tables: [
        { id: t1, x: 0.25, y: 0.75, rotation: 45 },
        { id: t2, x: 0.6, y: 0.4, rotation: 450 },
      ],
      newTables: [
        { roomId: s.roomId, name: `  Nowy  ${tag}`, seatCount: 4, shape: "round", x: 0.9, y: 0.9, rotation: 0 },
      ],
      rooms: [{ id: s.roomId, outline: OUTLINE }],
      chairPitch: hasPlan ? 0.04 : null,
    });
    try {
      expect(result).toEqual({ status: "applied" });
      const venue = await getVenue(localPg(), event.id);
      expect(venue.tables.find((table) => table.id === t1)).toMatchObject({ x: 0.25, y: 0.75, rotation: 45 });
      expect(venue.tables.find((table) => table.id === t2)).toMatchObject({ x: 0.6, y: 0.4, rotation: 90 });
      expect(venue.tables.find((table) => table.name === `Nowy ${tag}`)).toMatchObject({
        seatCount: 4,
        roomId: s.roomId,
      });
      expect(venue.tables).toHaveLength(tableCount + 1);
      expect(venue.rooms.find((room) => room.id === s.roomId)?.outline).toEqual(OUTLINE);
      if (hasPlan) {
        expect(venue.chairPitch).toBe(0.04);
      }
      // Seat assignments and pins are untouched.
      expect(await getAssignments(localPg(), event.id)).toEqual(before);
    } finally {
      if (hasPlan) {
        await setChairPitch(localPg(), event.id, originalPitch);
      }
    }
  });

  it("reads a proposal (mock) without guest data and applies its lines in place, seats and pins untouched", async () => {
    const { s } = await setup();
    const [t1, t2] = s.tableIds;
    const [g1, g2] = s.guestIds;
    await seatGuest(localPg(), event.id, g1, t1, 2);
    await setPinned(localPg(), event.id, g1, true);
    await seatGuest(localPg(), event.id, g2, t2, 1);
    const before = await getAssignments(localPg(), event.id);
    // The plan is a singleton: upload one only when there is none, and remove it again.
    const uploadedPlan = !(await planExists(db, event.id));
    if (uploadedPlan) {
      expect((await savePlanImage(localPg(), event.id, TINY_PNG)).status).toBe("saved");
    }
    const mock = createMockLayoutProvider({ delayMs: 0 });
    const prompts: string[] = [];
    const recording: VenueVisionProvider = {
      ...mock,
      readLayout(input, options) {
        prompts.push(JSON.stringify(input.venue));
        return mock.readLayout(input, options);
      },
    };
    try {
      const result = await proposeVenueLayout(localPg(), event.id, recording, TINY_PNG);
      if (result.status !== "proposed") {
        throw new Error(`no proposal: ${result.status}`);
      }
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(s.tableNames[0]);
      for (const name of s.guestNames) {
        expect(prompts[0]).not.toContain(name);
      }
      // Nothing is written by the read.
      expect(await getAssignments(localPg(), event.id)).toEqual(before);

      // Apply only what concerns this test's own rows (the event may hold real tables).
      const ours = result.proposal.updates.filter((update) => s.tableIds.includes(update.tableId));
      expect(ours.map((update) => update.tableId).sort()).toEqual([t1, t2].sort());
      const [newTable] = result.proposal.newTables;
      const applied = await applyVenueLayout(localPg(), event.id, {
        tables: ours.map((update) => ({ id: update.tableId, x: update.x, y: update.y, rotation: update.rotation })),
        newTables: [{ ...newTable, roomId: s.roomId, name: `${newTable.name} ${s.tableNames[0]}` }],
        rooms: result.proposal.rooms
          .filter((room) => room.roomId === s.roomId)
          .map((room) => ({ id: room.roomId, outline: room.outline })),
        chairPitch: null,
      });
      expect(applied).toEqual({ status: "applied" });
      const venue = await getVenue(localPg(), event.id);
      for (const update of ours) {
        expect(venue.tables.find((table) => table.id === update.tableId)).toMatchObject({
          x: update.x,
          y: update.y,
          rotation: update.rotation,
        });
      }
      // The rectangular table turned 90° (the mock's tell).
      expect(venue.tables.find((table) => table.id === t2)?.rotation).toBe(90);
      expect(venue.tables.filter((table) => table.roomId === s.roomId)).toHaveLength(3);
      expect(await getAssignments(localPg(), event.id)).toEqual(before);
    } finally {
      if (uploadedPlan) {
        await deleteTestPlan(db, event.id);
      }
    }
  });

  it("refuses unknown ids, duplicate names and too many tables without writing anything", async () => {
    const { tag, s } = await setup();
    const [t1, t2] = s.tableIds;
    const venueBefore = await getVenue(localPg(), event.id);
    const move = { id: t1, x: 0.01, y: 0.02, rotation: 10 };
    const newTable = (name: string) => ({
      roomId: s.roomId,
      name,
      seatCount: 4,
      shape: "round" as const,
      x: 0.5,
      y: 0.5,
      rotation: 0,
    });

    expect(
      await applyVenueLayout(localPg(), event.id, {
        tables: [move, { id: UNKNOWN_ID, x: 0.5, y: 0.5, rotation: 0 }],
        newTables: [],
        rooms: [],
        chairPitch: null,
      }),
    ).toEqual({ status: "table-not-found" });
    expect(
      await applyVenueLayout(localPg(), event.id, {
        tables: [move],
        newTables: [newTable(`Inny ${tag}`)],
        rooms: [{ id: UNKNOWN_ID, outline: OUTLINE }],
        chairPitch: null,
      }),
    ).toEqual({ status: "room-not-found" });
    expect(
      await applyVenueLayout(localPg(), event.id, {
        tables: [move],
        newTables: [newTable(`Ok ${tag}`), newTable(s.tableNames[1].toUpperCase())],
        rooms: [],
        chairPitch: null,
      }),
    ).toEqual({ status: "duplicate" });
    const many = Array.from({ length: MAX_TABLES - venueBefore.tables.length + 1 }, (_, index) =>
      newTable(`Masa ${index} ${tag}`),
    );
    expect(
      await applyVenueLayout(localPg(), event.id, { tables: [move], newTables: many, rooms: [], chairPitch: null }),
    ).toEqual({
      status: "too-many",
      limit: MAX_TABLES,
    });

    const venueAfter = await getVenue(localPg(), event.id);
    expect(venueAfter).toEqual(venueBefore);
    expect(venueAfter.tables.find((table) => table.id === t2)?.rotation).toBe(0);
  });
});
