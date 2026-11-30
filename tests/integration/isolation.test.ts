import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveAccess } from "@/lib/access/resolve";
import { createMockProvider, generateTopic, getAiTopicUsage } from "@/lib/ai-topics";
import { getGuestStateVersion, getGuestLinks, revokeGuestKey } from "@/lib/guest-links";
import { deleteGuess, getGuessBoard, getGuestGuess, saveGuessByOrganizer, submitGuestGuess } from "@/lib/guesses";
import { createGroup, deleteGuest, dissolveGroup, getGuestList, updateGuest } from "@/lib/guests";
import {
  addDrinkItem,
  addOrderItem,
  deleteDrinkItem,
  deleteOrderItem,
  getDrinkItems,
  getOrderItems,
  getRestaurantView,
  markGuestPiece,
  markOrderPieces,
  updateDrinkItem,
  updateOrderItem,
} from "@/lib/orders";
import type { DbClient } from "@/lib/postgres-client";
import { addQuestions, deleteQuestion, getQuestionList, updateQuestion } from "@/lib/questions";
import { getResetPreview, RESET_PARTS, resetEvent } from "@/lib/reset";
import {
  getAssignments,
  getLatestSnapshot,
  getNeighbourHistory,
  getSeatOccupancy,
  getSnapshot,
  publishSeating,
  restoreSnapshot,
  saveDraft,
  seatGuest,
  setPinned,
  unseatGuest,
} from "@/lib/seating";
import { errorMessage, json, rpcValue, rpcVoid, sqlState } from "@/lib/sql";
import { getTvScreenVersion, getTvSpotlight, hideTvSpotlight, showOnTv } from "@/lib/tv-spotlight";
import {
  addTable,
  applyVenueLayout,
  deleteRoom,
  deleteTable,
  getPlanImage,
  getVenue,
  renameRoom,
  savePlanImage,
  updateTable,
} from "@/lib/venue";
import {
  createTestEvent,
  createTestSeating,
  hasLocalDb,
  hasSupabaseRest,
  localDb,
  readGuestKeys,
  releaseTestEvent,
  supabaseRestEnv,
  testTag,
  TINY_PNG,
  writeGuestAccessEnabled,
  type TestEvent,
  type TestSeating,
} from "./helpers";

// multi-tenant-events: two events of two restaurants, both filled with a bit of everything. Every operation called
// with A's event id and B's row ids answers like an unknown id and leaves B untouched; every read of A shows nothing
// of B; the DB functions and the composite foreign keys refuse the same mix at the database level; B's polling tokens
// never move because of A (and vice versa); a reset of A leaves B as it was.

interface Fixture {
  event: TestEvent;
  tag: string;
  seating: TestSeating;
  groupId: number;
  snapshotId: number;
  questionId: number;
  lineId: number;
  drinkId: number;
  spotlight: string;
}

const fast = createMockProvider({ delayMs: () => 0 });

describe.skipIf(!hasLocalDb)("isolation between events (multi-tenant-events)", () => {
  let db: DbClient;
  let a: Fixture;
  let b: Fixture;

  // The SQLSTATE a statement fails with, null when it succeeds (an error without one gives its text instead).
  const codeOf = (query: Promise<unknown>) =>
    query.then(
      () => null,
      (error: unknown) => sqlState(error) ?? errorMessage(error),
    );

  // Guests 0..2 seated at the round table (0 and 1 a group), guest 3 without a seat; a plan, a published snapshot,
  // a guess, a question, an order line with a delivered piece, a drink, an AI attempt and a TV spotlight.
  async function fill(label: string): Promise<Fixture> {
    const event = await createTestEvent(db, label);
    const tag = testTag();
    expect((await savePlanImage(localDb(), event.id, TINY_PNG)).status).toBe("saved");
    const seating = await createTestSeating(
      db,
      event.id,
      tag,
      [
        { seatCount: 6, shape: "round" },
        { seatCount: 6, shape: "rectangular" },
      ],
      4,
    );
    const [g0, g1, g2] = seating.guestIds;
    const [round] = seating.tableIds;
    const group = await createGroup(localDb(), event.id, [g0, g1]);
    if (group.status !== "created") {
      throw new Error(group.status);
    }
    for (const [index, guestId] of [g0, g1, g2].entries()) {
      expect((await seatGuest(localDb(), event.id, guestId, round, index + 1)).status).toBe("seated");
    }
    const published = await publishSeating(localDb(), event.id);
    expect((await saveGuessByOrganizer(localDb(), event.id, g0, 150_000)).status).toBe("saved");
    const questions = await addQuestions(localDb(), event.id, "generyczne", [`Pytanie ${tag} o izolację?`]);
    if (questions.status !== "added") {
      throw new Error(questions.status);
    }
    expect(
      await addOrderItem(localDb(), event.id, {
        name: `Schabowy ${tag}`,
        note: null,
        quantity: 2,
        unitPriceGrosze: 4_900,
        assignment: { guestId: g0 },
      }),
    ).toEqual({ status: "added" });
    const [line] = await getOrderItems(localDb(), event.id);
    const lineId = line.id;
    expect(await markOrderPieces(localDb(), event.id, lineId, [1], true)).toEqual({ status: "marked" });
    expect(
      await addDrinkItem(localDb(), event.id, { name: `Piwo ${tag}`, quantity: 4, unitPriceGrosze: 1_400 }),
    ).toEqual({
      status: "added",
    });
    const [drink] = await getDrinkItems(localDb(), event.id);
    const drinkId = drink.id;
    expect((await generateTopic(localDb(), event.id, fast, { guestId: null, category: null })).status).toBe(
      "generated",
    );
    const spotlight = `Na ekranie ${tag}?`;
    expect((await showOnTv(localDb(), event.id, "question", spotlight)).status).toBe("shown");
    await writeGuestAccessEnabled(db, event.id, true);
    return {
      event,
      tag,
      seating,
      groupId: group.groupId,
      snapshotId: published.snapshotId,
      questionId: questions.added[0].id,
      lineId,
      drinkId,
      spotlight,
    };
  }

  // Everything an event's pages and APIs can show, in one value (compared before/after, searched for the other tag).
  async function everything(fixture: Fixture) {
    const id = fixture.event.id;
    const [guests, venue, assignments, occupancy, latest, history, guesses, questions, orders, drinks, ai, tv, reset] =
      await Promise.all([
        getGuestList(localDb(), id),
        getVenue(localDb(), id),
        getAssignments(localDb(), id),
        getSeatOccupancy(localDb(), id),
        getLatestSnapshot(localDb(), id),
        getNeighbourHistory(localDb(), id),
        getGuessBoard(localDb(), id),
        getQuestionList(localDb(), id),
        getOrderItems(localDb(), id),
        getDrinkItems(localDb(), id),
        getAiTopicUsage(localDb(), id),
        getTvSpotlight(localDb(), id),
        getResetPreview(localDb(), id),
      ]);
    const links = await getGuestLinks(localDb(), id);
    const restaurant = await getRestaurantView(localDb(), id);
    return {
      guests,
      venue,
      assignments,
      occupancy,
      latest,
      history,
      guesses,
      questions,
      orders,
      drinks,
      ai,
      tv,
      reset,
      links,
      restaurant,
    };
  }

  beforeAll(async () => {
    db = localDb();
    a = await fill("A");
    b = await fill("B");
  });

  afterAll(async () => {
    await releaseTestEvent(db, a.event);
    await releaseTestEvent(db, b.event);
  });

  it("every read of A contains nothing of B, and the other way round", async () => {
    const [ofA, ofB] = await Promise.all([everything(a), everything(b)]);
    expect(JSON.stringify(ofA)).not.toContain(b.tag);
    expect(JSON.stringify(ofB)).not.toContain(a.tag);
    expect(JSON.stringify(ofA)).toContain(a.tag);
    expect(ofA.history.snapshotCount).toBe(1);
    expect(ofA.latest?.id).toBe(a.snapshotId);
    expect(ofA.ai.used).toBe(1);
    expect(ofA.tv?.text).toBe(a.spotlight);
    expect(ofA.reset?.counts).toEqual(ofB.reset?.counts);
    expect((await getPlanImage(localDb(), a.event.id))?.bytes.byteLength).toBe(TINY_PNG.byteLength);
  });

  it("answers every service operation with A's event and B's ids like an unknown id, and B stays as it was", async () => {
    const before = await everything(b);
    const id = a.event.id;
    const [guestB, b1, b2, b3] = b.seating.guestIds;
    const [tableB] = b.seating.tableIds;
    const [a0, , , a3] = a.seating.guestIds;
    const [tableA] = a.seating.tableIds;

    // Guests and groups.
    expect(await updateGuest(localDb(), id, guestB, { displayName: `Przejęty ${a.tag}` })).toEqual({
      status: "not-found",
    });
    expect(await updateGuest(localDb(), id, guestB, { isAbsent: true })).toEqual({ status: "not-found" });
    expect(await deleteGuest(localDb(), id, guestB)).toEqual({ status: "not-found" });
    expect(await createGroup(localDb(), id, [b2, b3])).toEqual({ status: "not-found" });
    expect(await createGroup(localDb(), id, [a3, b3])).toEqual({ status: "not-found" });
    expect(await dissolveGroup(localDb(), id, b.groupId)).toEqual({ status: "not-found" });
    expect(await revokeGuestKey(localDb(), id, guestB)).toEqual({ status: "not-found" });

    // Venue.
    expect(await renameRoom(localDb(), id, b.seating.roomId, `Sala ${a.tag} 2`)).toEqual({ status: "not-found" });
    expect(await deleteRoom(localDb(), id, b.seating.roomId)).toEqual({ status: "not-found" });
    const table = { name: `Obcy ${a.tag}`, seatCount: 4, shape: "round" as const, x: 0.5, y: 0.5 };
    expect(await addTable(localDb(), id, { ...table, roomId: b.seating.roomId })).toEqual({ status: "room-not-found" });
    expect(await updateTable(localDb(), id, tableB, { name: `Obcy ${a.tag}` })).toEqual({ status: "not-found" });
    expect(await updateTable(localDb(), id, tableA, { roomId: b.seating.roomId })).toEqual({
      status: "room-not-found",
    });
    expect(await deleteTable(localDb(), id, tableB)).toEqual({ status: "not-found" });
    expect(
      await applyVenueLayout(localDb(), id, {
        tables: [{ id: tableB, x: 0.2, y: 0.2, rotation: 0 }],
        newTables: [],
        rooms: [],
        chairPitch: null,
      }),
    ).toEqual({ status: "table-not-found" });

    // Seating, snapshots and drafts.
    expect(await seatGuest(localDb(), id, guestB, tableA, 5)).toEqual({ status: "guest-not-found" });
    expect(await seatGuest(localDb(), id, a3, tableB, 5)).toEqual({ status: "table-not-found" });
    expect(await setPinned(localDb(), id, guestB, true)).toEqual({ status: "guest-not-found" });
    expect(await unseatGuest(localDb(), id, guestB)).toEqual({ status: "guest-not-found" });
    expect(await getSnapshot(localDb(), id, b.snapshotId)).toBeNull();
    expect(await restoreSnapshot(localDb(), id, b.snapshotId)).toEqual({ status: "not-found" });
    expect((await saveDraft(localDb(), id, [{ guestId: guestB, tableId: tableB, seat: 1 }])).status).toBe("invalid");

    // Guesses.
    expect(await saveGuessByOrganizer(localDb(), id, guestB, 1)).toEqual({ status: "not-found" });
    expect(await saveGuessByOrganizer(localDb(), id, b1, 1, 1)).toEqual({ status: "not-found" });
    expect(await deleteGuess(localDb(), id, guestB)).toEqual({ status: "not-found" });
    expect(await submitGuestGuess(localDb(), id, guestB, 1)).toEqual({ status: "not-found" });
    expect(await submitGuestGuess(localDb(), id, guestB, 1, 1)).toEqual({ status: "not-found" });
    expect(await getGuestGuess(localDb(), id, guestB)).toMatchObject({
      intakeOpen: false,
      amountGrosze: null,
      predictedPlace: null,
    });

    // Questions.
    expect(await updateQuestion(localDb(), id, b.questionId, { text: `Przejęte ${a.tag} pytanie?` })).toEqual({
      status: "not-found",
    });
    expect(await deleteQuestion(localDb(), id, b.questionId)).toEqual({ status: "not-found" });

    // Orders and drinks.
    const line = { name: `Obce ${a.tag}`, note: null, quantity: 1, unitPriceGrosze: 100 };
    expect(await addOrderItem(localDb(), id, { ...line, assignment: { guestId: guestB } })).toEqual({
      status: "place-gone",
    });
    expect(await addOrderItem(localDb(), id, { ...line, assignment: { tableId: tableB } })).toEqual({
      status: "place-gone",
    });
    expect(await updateOrderItem(localDb(), id, b.lineId, { quantity: 9 })).toEqual({ status: "not-found" });
    expect(await updateOrderItem(localDb(), id, b.lineId, { delivered: false })).toEqual({ status: "not-found" });
    expect(await updateOrderItem(localDb(), id, a.lineId, { assignment: { tableId: tableB } })).toEqual({
      status: "place-gone",
    });
    expect(await markOrderPieces(localDb(), id, b.lineId, null, false)).toEqual({ status: "not-found" });
    expect(await markGuestPiece(localDb(), id, a0, b.lineId, 2, true)).toEqual({ status: "not-found" });
    expect(await markGuestPiece(localDb(), b.event.id, a0, b.lineId, 2, true)).toEqual({ status: "not-found" });
    expect(await deleteOrderItem(localDb(), id, b.lineId)).toEqual({ status: "not-found" });
    expect(await updateDrinkItem(localDb(), id, b.drinkId, { quantity: 99 })).toEqual({ status: "not-found" });
    expect(await deleteDrinkItem(localDb(), id, b.drinkId)).toEqual({ status: "not-found" });

    // AI topics and the TV.
    expect(await generateTopic(localDb(), id, fast, { guestId: guestB, category: null })).toEqual({
      status: "not-found",
    });
    await hideTvSpotlight(localDb(), id);
    expect(await getTvSpotlight(localDb(), b.event.id)).toMatchObject({ text: b.spotlight });
    await showOnTv(localDb(), id, "question", a.spotlight);

    expect(await everything(b)).toEqual(before);
  });

  it("refuses B's ids in the DB functions called for A, like unknown ids", async () => {
    const before = await everything(b);
    const id = a.event.id;
    const [guestB, , , b3] = b.seating.guestIds;
    const [tableB] = b.seating.tableIds;
    const [a0] = a.seating.guestIds;
    const [tableA] = a.seating.tableIds;
    // The error text a call fails with (undefined when it succeeds).
    const message = (call: Promise<unknown>) =>
      call.then(
        () => undefined,
        (error: unknown) => errorMessage(error),
      );

    expect(
      await message(rpcVoid(db, "seat_guest", { p_event_id: id, p_guest_id: guestB, p_table_id: tableA, p_seat: 5 })),
    ).toBe("GUEST_NOT_FOUND");
    expect(
      await message(rpcVoid(db, "seat_guest", { p_event_id: id, p_guest_id: a0, p_table_id: tableB, p_seat: 5 })),
    ).toBe("TABLE_NOT_FOUND");
    expect(await message(rpcValue(db, "create_guest_group", { p_event_id: id, p_guest_ids: [a0, b3] }))).toBe(
      "GUEST_NOT_FOUND",
    );
    expect(
      await message(rpcVoid(db, "save_guest_guess", { p_event_id: id, p_guest_id: guestB, p_amount_grosze: 1 })),
    ).toBe("GUEST_NOT_FOUND");
    expect(
      await message(
        rpcVoid(db, "save_guest_guess_with_place", {
          p_event_id: id,
          p_guest_id: guestB,
          p_amount_grosze: 1,
          p_predicted_place: 1,
        }),
      ),
    ).toBe("GUEST_NOT_FOUND");
    for (const guestId of [null, a0]) {
      expect(
        await message(
          rpcVoid(db, "set_order_pieces", {
            p_event_id: id,
            p_item_id: b.lineId,
            p_pieces: null,
            p_delivered: false,
            p_guest_id: guestId,
          }),
        ),
      ).toBe("ITEM_NOT_FOUND");
    }
    expect(
      await message(
        rpcValue(db, "reserve_ai_topic", {
          p_event_id: id,
          p_guest_id: guestB,
          p_category: "generyczne",
          p_guest_limit: 5,
          p_event_limit: 1000,
        }),
      ),
    ).toBe("GUEST_NOT_FOUND");
    const assignmentsOfA = await getAssignments(localDb(), id);
    const replaced = await codeOf(
      rpcVoid(db, "replace_seating", {
        p_event_id: id,
        // B's guest 3 has no seat (a seated one would hit the one-seat-per-guest key first).
        p_seats: json([{ guest_id: b3, table_id: tableA, seat: 6 }]),
      }),
    );
    expect(replaced).toBe("23503");
    expect(await getAssignments(localDb(), id)).toEqual(assignmentsOfA);

    expect(await everything(b)).toEqual(before);
  });

  it("refuses rows of A that point at rows of B (composite foreign keys)", async () => {
    const before = await everything(b);
    const id = a.event.id;
    const [guestB, b1, , b3] = b.seating.guestIds;
    const [tableB] = b.seating.tableIds;
    const [, , , a3] = a.seating.guestIds;
    const [tableA] = a.seating.tableIds;
    const insertCode = (table: string, row: Record<string, string | number>) =>
      codeOf(db`insert into public.${db(table)} ${db(row)}`);
    const codes = [
      // B's guest 3 has no seat (a seated one would hit the one-seat-per-guest key first).
      await insertCode("seat_assignment", { event_id: id, guest_id: b3, table_id: tableA, seat: 6 }),
      await insertCode("seat_assignment", { event_id: id, guest_id: a3, table_id: tableB, seat: 6 }),
      await insertCode("order_item", { event_id: id, name: "x", quantity: 1, unit_price_grosze: 1, guest_id: guestB }),
      await insertCode("order_item", { event_id: id, name: "x", quantity: 1, unit_price_grosze: 1, table_id: tableB }),
      await insertCode("order_piece", { event_id: id, order_item_id: b.lineId, piece: 2, marked_by: "organizer" }),
      await insertCode("order_piece", {
        event_id: id,
        order_item_id: a.lineId,
        piece: 2,
        marked_by: "guest",
        guest_id: guestB,
      }),
      await insertCode("ai_topic", { event_id: id, requester: "guest", guest_id: guestB, category: "generyczne" }),
      await insertCode("venue_table", {
        event_id: id,
        room_id: b.seating.roomId,
        name: `Obcy ${a.tag}`,
        seat_count: 4,
        shape: "round",
        pos_x: 0.5,
        pos_y: 0.5,
      }),
      await codeOf(db`update public.guest set group_id = ${b.groupId} where id = ${a3}`),
    ];
    expect(codes).toEqual(Array.from({ length: codes.length }, () => "23503"));

    // The one accepted gap (plan-review F3): guess.guest_id keeps its single-column foreign key (PostgREST's guest →
    // guess one-to-one embed), so only the service and the DB functions guard it (see the test above).
    const stray = await insertCode("guess", { event_id: id, guest_id: b1, amount_grosze: 1 });
    expect(stray).toBeNull();
    await db`delete from public.guess where guest_id = ${b1} and event_id = ${id}`;

    expect(await everything(b)).toEqual(before);
  });

  it("never moves A's polling tokens because of B", async () => {
    const [a0] = a.seating.guestIds;
    const [, , b2] = b.seating.guestIds;
    const [, bRectangular] = b.seating.tableIds;
    const guestA = { id: a0, displayName: a.seating.guestNames[0] };
    const read = () =>
      Promise.all([
        getTvScreenVersion(localDb(), a.event.id),
        getGuestStateVersion(localDb(), a.event.id, guestA),
        getRestaurantView(localDb(), a.event.id).then((view) => view.version),
      ]);
    const before = await read();

    expect((await unseatGuest(localDb(), b.event.id, b2)).status).toBe("unseated");
    expect((await publishSeating(localDb(), b.event.id)).status).toBe("published");
    expect((await showOnTv(localDb(), b.event.id, "question", `Nowe ${b.tag}?`)).status).toBe("shown");
    expect(
      await addOrderItem(localDb(), b.event.id, {
        name: `Woda ${b.tag}`,
        note: null,
        quantity: 1,
        unitPriceGrosze: 900,
        assignment: { tableId: bRectangular },
      }),
    ).toEqual({ status: "added" });
    expect(await markOrderPieces(localDb(), b.event.id, b.lineId, [2], true)).toEqual({ status: "marked" });

    expect(await read()).toEqual(before);
  });

  it("opens every key only on its own event", async () => {
    for (const fixture of [a, b]) {
      const { event } = fixture;
      const keys = await readGuestKeys(db, fixture.seating.guestIds);
      const guestKey = keys.get(fixture.seating.guestIds[0]) ?? "";
      for (const [role, key] of [
        ["organizer", event.organizerKey],
        ["tv", event.tvKey],
        ["restaurant", event.restaurantKey],
        ["guest", guestKey],
      ] as const) {
        expect((await resolveAccess(localDb(), role, key))?.event.id).toBe(event.id);
      }
    }
  });

  it.skipIf(!hasSupabaseRest)("does not serve restaurants to anonymous REST requests", async () => {
    const env = supabaseRestEnv();
    if (!env) {
      throw new Error("unreachable: the probe is skipped without a local Supabase");
    }
    for (const headers of [{}, { apikey: "anything" }] as Record<string, string>[]) {
      const response = await fetch(`${env.url}/rest/v1/restaurant?select=*`, { headers });
      const body = await response.text();
      expect(body).not.toContain(`Restauracja A`);
      if (response.ok) {
        expect(JSON.parse(body)).toEqual([]);
      }
      const insert = await fetch(`${env.url}/rest/v1/restaurant`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Obca" }),
      });
      expect(insert.ok).toBe(false);
    }
  });

  it("a reset of A (every part) leaves B exactly as it was", async () => {
    const before = await everything(b);
    const outcome = await resetEvent(localDb(), a.event.id, RESET_PARTS);
    expect(outcome.status).toBe("reset");
    const afterA = await getResetPreview(localDb(), a.event.id);
    expect(afterA?.counts).toMatchObject({ guests: 0, orders: 0, snapshots: 0, aiAttempts: 0, plan: false });
    expect(await getTvSpotlight(localDb(), a.event.id)).toBeNull();
    expect(await everything(b)).toEqual(before);
  });
});
