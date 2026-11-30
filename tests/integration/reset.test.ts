import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { saveGuessByOrganizer, setCorrectAmount, setGuessIntakeOpen } from "@/lib/guesses";
import { setGuestAccess } from "@/lib/guest-links";
import { createGroup, getGuestList } from "@/lib/guests";
import { addMenuItem } from "@/lib/menu/service";
import { addQuestions, getQuestionList, starterQuestionRows } from "@/lib/questions";
import { getResetPreview, RESET_PARTS, resetEvent } from "@/lib/reset";
import { getRsvpBoard, saveRsvpByOrganizer, updateRsvpSettings } from "@/lib/rsvp/service";
import { publishSeating, seatGuest, setPinned } from "@/lib/seating";
import type { DbClient } from "@/lib/postgres-client";
import { json, maybeOne, one, rpcValue } from "@/lib/sql";
import { savePlanImage } from "@/lib/venue";
import type { ResetCountsDto, ResetPart } from "@/types";
import {
  createTestEvent,
  createTestSeating,
  hasLocalDb,
  hasSupabaseRest,
  localDb,
  readEventKeys,
  readGuestKeys,
  releaseTestEvent,
  supabaseRestEnv,
  testTag,
  TINY_PNG,
  type TestEvent,
} from "./helpers";

// The organizer reset against the local DB, on the suite's own event (multi-tenant-events: a reset touches only its
// event; tests/integration/isolation.test.ts checks that another event keeps everything).
describe.skipIf(!hasLocalDb)("organizer reset", () => {
  let db: DbClient;
  let event: TestEvent;
  let restUrl: string;
  // rsvp-reset: one catalog item of the suite's restaurant (the event's full menu offers it as the RSVP option).
  const RSVP_DISH = `Zupa resetu ${testTag()}`;

  beforeAll(async () => {
    db = localDb();
    event = await createTestEvent(db);
    const dish = await addMenuItem(localDb(), event.restaurantId, {
      name: RSVP_DISH,
      course: "soup",
      priceGrosze: 1_500,
    });
    if (dish.status !== "added") {
      throw new Error(dish.status);
    }
    // Supabase's REST API, only for the browser-role probes (they skip without it; removed in phase 4 with Supabase).
    const rest = supabaseRestEnv();
    restUrl = rest ? `${rest.url}/rest/v1` : "";
  });

  afterAll(async () => {
    await releaseTestEvent(db, event);
  });

  async function count(
    table: "guest" | "guest_group" | "question" | "seating_snapshot" | "drink_item",
  ): Promise<number> {
    const row = one(
      await db<{ count: number }[]>`select count(*) as count from public.${db(table)} where event_id = ${event.id}`,
    );
    return row.count;
  }

  async function counts(): Promise<ResetCountsDto> {
    const preview = await getResetPreview(localDb(), event.id);
    if (!preview) {
      throw new Error("no event");
    }
    return preview.counts;
  }

  async function reset(parts: readonly ResetPart[]) {
    const outcome = await resetEvent(localDb(), event.id, parts);
    if (outcome.status !== "reset") {
      throw new Error(`reset failed: ${outcome.status}`);
    }
    return outcome.result;
  }

  async function guestIds(): Promise<number[]> {
    const rows = await db<{ id: number }[]>`select id from public.guest where event_id = ${event.id} order by id`;
    return rows.map((row) => row.id);
  }

  async function maxSnapshotId(): Promise<number> {
    const rows = await db<{ id: number }[]>`select id from public.seating_snapshot order by id desc limit 1`;
    return maybeOne(rows)?.id ?? 0;
  }

  // Something in every part: a plan, a room with two tables, six guests (a pair among them), three seated (one
  // pinned), one published snapshot, two guesses, a correct amount, intake closed, two AI attempts, guest access on,
  // one extra question and (rsvp-reset) one dish option, a deadline and two RSVP answers (one „no” = absent).
  const SEEDED: ResetCountsDto = {
    guesses: 2,
    correctAmountSet: true,
    intakeOpen: false,
    aiAttempts: 2,
    aiUsed: 1,
    seats: 3,
    pinned: 1,
    snapshots: 1,
    guests: 6,
    groups: 1,
    plan: true,
    rooms: 1,
    tables: 2,
    // Two order lines and one drink (bill-drinks: the part counts and deletes both).
    orders: 3,
    questions: starterQuestionRows().length + 1,
    guestAccessEnabled: true,
    // pub-quiz: the quiz part is covered by tests/integration/pub-quiz.test.ts.
    quizAnswers: 0,
    quizAsked: 0,
    rsvpAnswers: 2,
    rsvpOptions: 1,
    rsvpDeadlineSet: true,
  };

  async function seed(): Promise<void> {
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
      6,
    );
    const [a, b, c] = seating.guestIds;
    const [round] = seating.tableIds;
    expect((await createGroup(localDb(), event.id, [a, b])).status).toBe("created");
    for (const [index, guestId] of [a, b, c].entries()) {
      expect((await seatGuest(localDb(), event.id, guestId, round, index + 1)).status).toBe("seated");
    }
    expect((await setPinned(localDb(), event.id, c, true)).status).toBe("updated");
    expect((await publishSeating(localDb(), event.id)).status).toBe("published");
    expect((await saveGuessByOrganizer(localDb(), event.id, a, 150_000)).status).toBe("saved");
    expect((await saveGuessByOrganizer(localDb(), event.id, b, 99_900)).status).toBe("saved");
    await setCorrectAmount(localDb(), event.id, 120_000);
    await setGuessIntakeOpen(localDb(), event.id, false);
    await db`
      insert into public.ai_topic (event_id, requester, guest_id, category, status) values
        (${event.id}, 'guest', ${a}, 'generyczne', 'succeeded'),
        (${event.id}, 'organizer', null, 'refleksyjne', 'failed')
    `;
    await setGuestAccess(localDb(), event.id, true);
    const [, rectangular] = seating.tableIds;
    await db`
      insert into public.order_item (event_id, name, quantity, unit_price_grosze, guest_id, table_id) values
        (${event.id}, ${`Schabowy ${tag}`}, 1, 4900, ${a}, null),
        (${event.id}, ${`Woda ${tag}`}, 2, 1200, null, ${rectangular})
    `;
    await db`
      insert into public.drink_item (event_id, name, quantity, unit_price_grosze)
        values (${event.id}, ${`Piwo ${tag}`}, 6, 1400)
    `;
    expect((await addQuestions(localDb(), event.id, "generyczne", [`Czy reset ${tag} działa?`])).status).toBe("added");
    const deadline = new Date(Date.now() + 86_400_000).toISOString();
    expect((await updateRsvpSettings(localDb(), event.id, { options: [RSVP_DISH], deadline }, new Date())).status).toBe(
      "updated",
    );
    // Guest a comes with the soup; guest f (not seated) says „no” and so is absent.
    const absentGuest = seating.guestIds[5];
    expect((await saveRsvpByOrganizer(localDb(), event.id, a, true, RSVP_DISH)).status).toBe("saved");
    expect((await saveRsvpByOrganizer(localDb(), event.id, absentGuest, false, null)).status).toBe("saved");
    expect(await counts()).toEqual(SEEDED);
  }

  describe("always (read-only or refused)", () => {
    it("counts what a reset would remove", async () => {
      const preview = await getResetPreview(localDb(), event.id);
      expect(preview?.starterQuestions).toBe(starterQuestionRows().length);
      expect(preview?.counts).toMatchObject({
        guests: await count("guest"),
        groups: await count("guest_group"),
        questions: await count("question"),
        snapshots: await count("seating_snapshot"),
      });
    });

    it("refuses an empty or unknown part list before touching anything", async () => {
      const before = await counts();
      for (const [parts, message] of [
        [[], "NO_PARTS"],
        [["nope"], "UNKNOWN_PART"],
        [["guesses", "nope"], "UNKNOWN_PART"],
      ] as const) {
        await expect(
          rpcValue(db, "reset_event", { p_event_id: event.id, p_parts: [...parts], p_starter_questions: json([]) }),
        ).rejects.toMatchObject({ message });
      }
      await expect(resetEvent(localDb(), event.id, [])).rejects.toThrow(TypeError);
      expect(await counts()).toEqual(before);
    });

    it.skipIf(!hasSupabaseRest)("gives browser roles neither function", async () => {
      for (const headers of [{}, { apikey: "anything" }] as Record<string, string>[]) {
        for (const [name, body] of [
          ["reset_counts", { p_event_id: event.id }],
          ["reset_event", { p_event_id: event.id, p_parts: ["guesses"], p_starter_questions: [] }],
        ] as const) {
          const call = await fetch(`${restUrl}/rpc/${name}`, {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
          expect(call.ok).toBe(false);
        }
      }
    });
  });

  describe("destructive (the suite's own event)", () => {
    beforeEach(async () => {
      await reset(RESET_PARTS);
    });

    it("guesses + AI usage reset only those", async () => {
      await seed();
      const keys = await readGuestKeys(db, await guestIds());
      const result = await reset(["guesses", "aiUsage"]);
      expect(result.parts).toEqual(["guesses", "aiUsage"]);
      expect(result.before).toEqual(SEEDED);
      expect(result.summary).toHaveLength(2);
      expect(await counts()).toEqual({
        ...SEEDED,
        guesses: 0,
        correctAmountSet: false,
        intakeOpen: true,
        aiAttempts: 0,
        aiUsed: 0,
      });
      expect(await readGuestKeys(db, await guestIds())).toEqual(keys);
    });

    it("guests take guesses, AI usage, seating, the quiz and the RSVP with them", async () => {
      await seed();
      const result = await reset(["guests"]);
      expect(result.parts).toEqual(["guesses", "aiUsage", "seating", "guests", "quiz", "rsvp"]);
      expect(await counts()).toEqual({
        ...SEEDED,
        guesses: 0,
        correctAmountSet: false,
        intakeOpen: true,
        aiAttempts: 0,
        aiUsed: 0,
        seats: 0,
        pinned: 0,
        snapshots: 0,
        guests: 0,
        groups: 0,
        rsvpAnswers: 0,
        rsvpOptions: 0,
        rsvpDeadlineSet: false,
      });
    });

    it("rsvp: the answers, the dish options and the deadline go; attendance (absences) and everything else stay", async () => {
      await seed();
      const absentBefore = (await getGuestList(localDb(), event.id)).guests.filter((guest) => guest.isAbsent).length;
      expect(absentBefore).toBe(1);
      const result = await reset(["rsvp"]);
      expect(result.parts).toEqual(["rsvp"]);
      expect(result.summary).toEqual([
        "Potwierdzenia: usunięto 2 odpowiedzi, 1 danie do wyboru i termin; potwierdzenia wyłączone, nieobecności zostają.",
      ]);
      expect(await counts()).toEqual({ ...SEEDED, rsvpAnswers: 0, rsvpOptions: 0, rsvpDeadlineSet: false });
      const board = await getRsvpBoard(localDb(), event.id, new Date());
      expect(board?.deadline).toBeNull();
      expect(board?.open).toBe(false);
      expect(board?.options).toEqual([]);
      expect(board?.guests.filter((guest) => guest.attending !== null)).toEqual([
        expect.objectContaining({ attending: false, dish: null, byOrganizer: true, answeredAt: null }),
      ]);
      // The absent guest stays absent (now „not coming”, marked by the organizer); nobody else changed.
      expect((await getGuestList(localDb(), event.id)).guests.filter((guest) => guest.isAbsent).length).toBe(1);
      expect(board?.counts).toMatchObject({ coming: 0, notComing: 1, noAnswer: 5 });
    });

    it("the venue takes the seating with it", async () => {
      await seed();
      const result = await reset(["venue"]);
      expect(result.parts).toEqual(["seating", "venue"]);
      expect(await counts()).toEqual({
        ...SEEDED,
        seats: 0,
        pinned: 0,
        snapshots: 0,
        plan: false,
        rooms: 0,
        tables: 0,
      });
    });

    it("orders: every order line and drink, nothing else; guests and tables leave their lines unassigned", async () => {
      await seed();
      await reset(["guests", "venue"]);
      const rows = await db`select guest_id, table_id from public.order_item where event_id = ${event.id}`;
      expect(rows).toEqual([
        { guest_id: null, table_id: null },
        { guest_id: null, table_id: null },
      ]);
      const result = await reset(["orders"]);
      expect(result.parts).toEqual(["orders"]);
      expect(result.summary).toEqual(["Zamówienia i napoje: usunięto 3 pozycje zamówienia."]);
      expect((await counts()).orders).toBe(0);
      expect(await count("drink_item")).toBe(0);
    });

    it("guest links: a fresh key for every guest and guest access off", async () => {
      await seed();
      const ids = await guestIds();
      const before = await readGuestKeys(db, ids);
      const result = await reset(["guestLinks"]);
      expect(result.guestKeysReplaced).toBe(ids.length);
      const after = await readGuestKeys(db, ids);
      expect(new Set(after.values()).size).toBe(ids.length);
      for (const id of ids) {
        expect(after.get(id)).toMatch(/^[A-Za-z0-9_-]{24}$/);
        expect(after.get(id)).not.toBe(before.get(id));
      }
      expect(await counts()).toEqual({ ...SEEDED, guestAccessEnabled: false });
    });

    it("with guests chosen too, guest links only switch guest access off", async () => {
      await seed();
      const result = await reset(["guests", "guestLinks"]);
      expect(result.guestKeysReplaced).toBe(0);
      expect(result.summary).toContain("Linki gości: dostęp gości wyłączony.");
      expect((await counts()).guestAccessEnabled).toBe(false);
    });

    it("questions: exactly the starter base again", async () => {
      await seed();
      const result = await reset(["questions"]);
      expect(result.questionsAdded).toBe(starterQuestionRows().length);
      const list = await getQuestionList(localDb(), event.id);
      expect(list.questions.map(({ category, text }) => ({ category, text }))).toEqual(starterQuestionRows());
      expect(list.starterMissing).toBe(0);
      expect(await counts()).toEqual({ ...SEEDED, questions: starterQuestionRows().length });
    });

    it("everything: an empty event with the starter questions, the same keys, and snapshot ids keep growing", async () => {
      await seed();
      const keys = await readEventKeys(db, event.id);
      const lastSnapshot = await maxSnapshotId();
      const result = await reset(RESET_PARTS);
      expect(result.parts).toEqual([...RESET_PARTS]);
      expect(result.before).toEqual(SEEDED);
      expect(result.summary).toHaveLength(RESET_PARTS.length);
      expect(await counts()).toEqual({
        guesses: 0,
        correctAmountSet: false,
        intakeOpen: true,
        aiAttempts: 0,
        aiUsed: 0,
        seats: 0,
        pinned: 0,
        snapshots: 0,
        guests: 0,
        groups: 0,
        plan: false,
        rooms: 0,
        tables: 0,
        orders: 0,
        questions: starterQuestionRows().length,
        guestAccessEnabled: false,
        quizAnswers: 0,
        quizAsked: 0,
        rsvpAnswers: 0,
        rsvpOptions: 0,
        rsvpDeadlineSet: false,
      });
      expect(await readEventKeys(db, event.id)).toEqual(keys);
      const published = await publishSeating(localDb(), event.id);
      expect(published.snapshotId).toBeGreaterThan(lastSnapshot);
    });

    it("refuses the questions part without starter rows and changes nothing", async () => {
      await seed();
      await expect(
        rpcValue(db, "reset_event", { p_event_id: event.id, p_parts: ["questions"], p_starter_questions: json([]) }),
      ).rejects.toMatchObject({ message: "NO_STARTER_QUESTIONS" });
      expect(await counts()).toEqual(SEEDED);
    });
  });
});
