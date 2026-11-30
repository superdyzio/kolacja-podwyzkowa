import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addOrderItem,
  deleteOrderItem,
  getOrderBoard,
  getRestaurantView,
  rotateRestaurantKey,
  updateOrderItem,
} from "@/lib/orders";
import type { DbClient } from "@/lib/postgres-client";
import { publishSeating, seatGuest } from "@/lib/seating";
import { errorMessage, one } from "@/lib/sql";
import type { OrderBoardDto } from "@/types";
import {
  createTestEvent,
  cleanupTestSeating,
  createTestSeating,
  deleteTestGuests,
  deleteTestSnapshots,
  hasLocalDb,
  localDb,
  releaseTestEvent,
  testTag,
  type TestEvent,
  type TestSeating,
} from "./helpers";

// The food order and the restaurant link (restaurant-orders) against the local DB. The suite works only on the
// lines, guests, tables and snapshot it creates and deletes them again; the restaurant key it rotates is put back.
describe.skipIf(!hasLocalDb)("restaurant orders", () => {
  let db: DbClient;
  let event: TestEvent;
  let seating: TestSeating | null = null;
  let snapshotId: number | null = null;
  let restaurantKey = "";
  const tag = testTag();
  const lineIds: number[] = [];

  async function readRestaurantKey(): Promise<string> {
    return one(await db<{ restaurant_key: string }[]>`select restaurant_key from public.event where id = ${event.id}`)
      .restaurant_key;
  }

  function mine(board: OrderBoardDto) {
    return board.items.filter((item) => item.name.endsWith(tag));
  }

  beforeAll(async () => {
    db = localDb();
    event = await createTestEvent(db);
    restaurantKey = await readRestaurantKey();
    seating = await createTestSeating(
      db,
      event.id,
      tag,
      [
        { seatCount: 4, shape: "round" },
        { seatCount: 4, shape: "rectangular" },
      ],
      3,
    );
    const [round] = seating.tableIds;
    expect((await seatGuest(localDb(), event.id, seating.guestIds[0], round, 2)).status).toBe("seated");
    expect((await seatGuest(localDb(), event.id, seating.guestIds[1], round, 1)).status).toBe("seated");
    const published = await publishSeating(localDb(), event.id);
    snapshotId = published.status === "published" ? published.snapshotId : null;
  });

  afterAll(async () => {
    await db`delete from public.order_item where id = any(${lineIds})`;
    await db`delete from public.order_item where name like ${`%${tag}`}`;
    if (snapshotId !== null) {
      await deleteTestSnapshots(db, [snapshotId]);
    }
    await cleanupTestSeating(db, seating);
    if (restaurantKey) {
      await db`update public.event set restaurant_key = ${restaurantKey} where id = ${event.id}`;
    }
    await releaseTestEvent(db, event);
  });

  it("adds lines for a guest, a table and nobody, and places them by the published seating", async () => {
    if (!seating) {
      throw new Error("no seating");
    }
    const [first, second, third] = seating.guestIds;
    const [round, rectangular] = seating.tableIds;
    const add = (name: string, assignment: Parameters<typeof addOrderItem>[2]["assignment"], quantity = 1) =>
      addOrderItem(localDb(), event.id, {
        name: `${name} ${tag}`,
        note: null,
        quantity,
        unitPriceGrosze: 4_900,
        assignment,
      });

    expect(await add("Schabowy", { guestId: first })).toEqual({ status: "added" });
    expect(await add("Żurek", { guestId: second }, 2)).toEqual({ status: "added" });
    expect(await add("Woda", { tableId: round })).toEqual({ status: "added" });
    expect(await add("Pierogi", { guestId: third })).toEqual({ status: "added" });
    expect(await add("Wino", { tableId: rectangular })).toEqual({ status: "added" });
    expect(await add("Tort", null)).toEqual({ status: "added" });
    expect(await add("Zupa", { guestId: 2_000_000_000 })).toEqual({ status: "place-gone" });

    const board = await getOrderBoard(localDb(), event.id);
    lineIds.push(...mine(board).map((item) => item.id));
    expect(mine(board)).toHaveLength(6);
    const table = board.placement.tables.find((placed) => placed.name === seating?.tableNames[0]);
    expect(table?.seats.map((seat) => [seat.seat, seat.guestName, seat.items.map((item) => item.name)])).toEqual([
      [1, seating.guestNames[1], [`Żurek ${tag}`]],
      [2, seating.guestNames[0], [`Schabowy ${tag}`]],
    ]);
    expect(table?.tableItems.map((item) => item.name)).toEqual([`Woda ${tag}`]);
    // Seated at an unpublished position: the third guest and the rectangular table's line wait for a seat.
    const rectangularTable = board.placement.tables.find((placed) => placed.name === seating?.tableNames[1]);
    expect(rectangularTable?.tableItems.map((item) => item.name)).toEqual([`Wino ${tag}`]);
    expect(board.placement.unplaced).toContainEqual(
      expect.objectContaining({ kind: "guest", name: seating.guestNames[2] }),
    );
    expect(board.placement.unassigned.map((item) => item.name)).toContain(`Tort ${tag}`);
    expect(board.guests.find((guest) => guest.id === first)?.seat).toEqual({ table: seating.tableNames[0], seat: 2 });
    expect(board.tables.find((option) => option.id === round)?.published).toBe(true);
  });

  it("ticks, edits, moves and deletes a line", async () => {
    if (!seating) {
      throw new Error("no seating");
    }
    const board = await getOrderBoard(localDb(), event.id);
    const zurek = mine(board).find((item) => item.name.startsWith("Żurek"));
    if (!zurek) {
      throw new Error("no line");
    }
    const before = await getRestaurantView(localDb(), event.id);
    expect(await updateOrderItem(localDb(), event.id, zurek.id, { delivered: true })).toEqual({ status: "updated" });
    const after = await getRestaurantView(localDb(), event.id);
    expect(after.version).not.toBe(before.version);
    expect(after.totals.toServe).toBe(before.totals.toServe - 2);

    expect(
      await updateOrderItem(localDb(), event.id, zurek.id, {
        assignment: { tableId: seating.tableIds[1] },
        unitPriceGrosze: 1_000,
      }),
    ).toEqual({ status: "updated" });
    const moved = mine(await getOrderBoard(localDb(), event.id)).find((item) => item.id === zurek.id);
    expect(moved).toMatchObject({
      guestId: null,
      tableId: seating.tableIds[1],
      unitPriceGrosze: 1_000,
      delivered: true,
    });

    expect(await updateOrderItem(localDb(), event.id, zurek.id, { assignment: { tableId: 2_000_000_000 } })).toEqual({
      status: "place-gone",
    });
    expect(await updateOrderItem(localDb(), event.id, 2_000_000_000, { delivered: true })).toEqual({
      status: "not-found",
    });
    expect(await deleteOrderItem(localDb(), event.id, zurek.id)).toEqual({ status: "deleted" });
    expect(await deleteOrderItem(localDb(), event.id, zurek.id)).toEqual({ status: "not-found" });
  });

  it("keeps a deleted guest's line, unassigned", async () => {
    if (!seating) {
      throw new Error("no seating");
    }
    const third = seating.guestIds[2];
    await deleteTestGuests(db, [third]);
    seating.guestIds = seating.guestIds.filter((id) => id !== third);
    const pierogi = mine(await getOrderBoard(localDb(), event.id)).find((item) => item.name.startsWith("Pierogi"));
    expect(pierogi).toMatchObject({ guestId: null, tableId: null });
  });

  it("never gives the restaurant prices or ids", async () => {
    const view = await getRestaurantView(localDb(), event.id);
    const json = JSON.stringify(view);
    expect(json).not.toMatch(/Grosze|guestId|tableId|"id"/);
    expect(json).not.toContain(event.organizerKey);
    expect(json).not.toContain(event.tvKey);
    expect(view.prep.some((line) => line.name === `Schabowy ${tag}`)).toBe(true);
  });

  it("refuses two places at once and out-of-range lines in the DB", async () => {
    if (!seating) {
      throw new Error("no seating");
    }
    // The error text an insert fails with (undefined when it succeeds).
    const insert = (row: Record<string, string | number>) =>
      db`insert into public.order_item ${db(row)}`.then(
        () => undefined,
        (error: unknown) => errorMessage(error),
      );
    const both = await insert({
      event_id: event.id,
      name: `Oba ${tag}`,
      quantity: 1,
      unit_price_grosze: 100,
      guest_id: seating.guestIds[0],
      table_id: seating.tableIds[0],
    });
    expect(both).toContain("order_item_one_place");
    const zero = await insert({ event_id: event.id, name: `Zero ${tag}`, quantity: 0, unit_price_grosze: 100 });
    expect(zero).toContain("order_item_quantity_range");
  });

  it("rotates the restaurant key", async () => {
    const before = await readRestaurantKey();
    const rotated = await rotateRestaurantKey(localDb(), event.id);
    expect(rotated).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(rotated).not.toBe(before);
    expect(await readRestaurantKey()).toBe(rotated);
  });
});
