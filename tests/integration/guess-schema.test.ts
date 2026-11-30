import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { DbClient } from "@/lib/postgres-client";
import { maybeOne, one, rpcVoid } from "@/lib/sql";
import {
  createTestEvent,
  createTestGuests,
  deleteTestGuests,
  hasLocalDb,
  hasSupabaseRest,
  localDb,
  readGuessSettings,
  releaseTestEvent,
  supabaseRestEnv,
  testTag,
  writeGuessSettings,
  type GuessSettings,
  type TestEvent,
} from "./helpers";

const UNKNOWN_ID = 999_999_999_999;
const MAX = 1_000_000_000;

// The guess schema (S-06) against the local DB: bounds, one guess per guest, cascade, the guest write function's
// intake check, and nothing for browser roles. Only the test's own guests are touched; the intake switch and the
// correct amount (shared event state) are put back after every test.
describe.skipIf(!hasLocalDb)("guess schema", () => {
  let db: DbClient;
  let event: TestEvent;
  let original: GuessSettings;
  let restUrl: string;
  const guestIds: number[] = [];

  beforeAll(async () => {
    db = localDb();
    event = await createTestEvent(db);
    original = await readGuessSettings(db, event.id);
    // Supabase's REST API, only for the browser-role probes (they skip without it; removed in phase 4 with Supabase).
    const rest = supabaseRestEnv();
    restUrl = rest ? `${rest.url}/rest/v1` : "";
  });

  afterEach(async () => {
    await writeGuessSettings(db, event.id, original);
    await deleteTestGuests(db, guestIds.splice(0));
  });

  afterAll(async () => {
    await releaseTestEvent(db, event);
  });

  async function guests(count: number): Promise<number[]> {
    const created = await createTestGuests(db, event.id, testTag(), count);
    guestIds.push(...created.ids);
    return created.ids;
  }

  async function guessOf(guestId: number) {
    return maybeOne(await db`select amount_grosze, entered_by from public.guess where guest_id = ${guestId}`);
  }

  async function setIntake(open: boolean) {
    await db`update public.event set guess_intake_open = ${open} where id = ${event.id}`;
  }

  function insertGuess(guestId: number, amount: number) {
    return db`
      insert into public.guess (event_id, guest_id, amount_grosze) values (${event.id}, ${guestId}, ${amount})
    `;
  }

  function saveGuestGuess(guestId: number, amount: number) {
    return rpcVoid(db, "save_guest_guess", { p_event_id: event.id, p_guest_id: guestId, p_amount_grosze: amount });
  }

  it("keeps amounts within 0 … 10 000 000 zł and one guess per guest", async () => {
    const [guest] = await guests(1);
    for (const amount of [-1, MAX + 1]) {
      await expect(insertGuess(guest, amount)).rejects.toMatchObject({ code: "23514" });
    }
    await insertGuess(guest, MAX);
    await expect(insertGuess(guest, 0)).rejects.toMatchObject({ code: "23505" });
    await expect(db`update public.guess set entered_by = 'tv' where guest_id = ${guest}`).rejects.toMatchObject({
      code: "23514",
    });
  });

  it("deletes the guess together with the guest", async () => {
    const [guest] = await guests(1);
    await insertGuess(guest, 100);
    await deleteTestGuests(db, guestIds.splice(0));
    const { count } = one(
      await db<{ count: number }[]>`select count(*) as count from public.guess where guest_id = ${guest}`,
    );
    expect(count).toBe(0);
  });

  it("saves and replaces the guest's own guess while intake is open", async () => {
    const [guest] = await guests(1);
    await setIntake(true);
    await saveGuestGuess(guest, 150_000);
    expect(await guessOf(guest)).toEqual({ amount_grosze: 150_000, entered_by: "guest" });
    await db`update public.guess set entered_by = 'organizer' where guest_id = ${guest}`;
    await saveGuestGuess(guest, 149_999);
    expect(await guessOf(guest)).toEqual({ amount_grosze: 149_999, entered_by: "guest" });
  });

  it("refuses the guest's save once intake is closed, and an unknown guest", async () => {
    const [guest] = await guests(1);
    await setIntake(true);
    await saveGuestGuess(guest, 100);
    await setIntake(false);
    await expect(saveGuestGuess(guest, 200)).rejects.toMatchObject({ message: "INTAKE_CLOSED" });
    expect(await guessOf(guest)).toEqual({ amount_grosze: 100, entered_by: "guest" });
    await expect(saveGuestGuess(UNKNOWN_ID, 100)).rejects.toMatchObject({ message: "GUEST_NOT_FOUND" });
    const tooMuch = await guests(1);
    await setIntake(true);
    await expect(saveGuestGuess(tooMuch[0] ?? 0, MAX + 1)).rejects.toMatchObject({ code: "23514" });
  });

  // guess-place
  async function placeOf(guestId: number) {
    return maybeOne(
      await db`select amount_grosze, predicted_place, entered_by from public.guess where guest_id = ${guestId}`,
    );
  }

  it("keeps a place prediction within 1 … 150 (MAX_GUESTS, scale-150) or none", async () => {
    const [guest] = await guests(1);
    await insertGuess(guest, 1);
    for (const place of [0, 151, -1]) {
      await expect(
        db`update public.guess set predicted_place = ${place} where guest_id = ${guest}`,
      ).rejects.toMatchObject({ code: "23514" });
    }
    for (const place of [1, 100, 150, null]) {
      await db`update public.guess set predicted_place = ${place} where guest_id = ${guest}`;
    }
  });

  it("saves the guest's amount and place together while intake is open; the old function keeps the place", async () => {
    const [guest] = await guests(1);
    await setIntake(true);
    const save = (amount: number, place: number | null, guestId = guest) =>
      rpcVoid(db, "save_guest_guess_with_place", {
        p_event_id: event.id,
        p_guest_id: guestId,
        p_amount_grosze: amount,
        p_predicted_place: place,
      });
    await save(150_000, 4);
    expect(await placeOf(guest)).toEqual({ amount_grosze: 150_000, predicted_place: 4, entered_by: "guest" });
    await saveGuestGuess(guest, 160_000);
    expect(await placeOf(guest)).toEqual({ amount_grosze: 160_000, predicted_place: 4, entered_by: "guest" });
    await save(170_000, null);
    expect(await placeOf(guest)).toEqual({ amount_grosze: 170_000, predicted_place: null, entered_by: "guest" });

    await setIntake(false);
    await expect(save(180_000, 5)).rejects.toMatchObject({ message: "INTAKE_CLOSED" });
    expect(await placeOf(guest)).toEqual({ amount_grosze: 170_000, predicted_place: null, entered_by: "guest" });
    await expect(save(1, 1, UNKNOWN_ID)).rejects.toMatchObject({ message: "GUEST_NOT_FOUND" });
    await setIntake(true);
    await expect(save(1, 151)).rejects.toMatchObject({ code: "23514" });
  });

  it("keeps the correct amount within the same bounds", async () => {
    for (const amount of [-1, MAX + 1]) {
      await expect(
        db`update public.event set correct_amount_grosze = ${amount} where id = ${event.id}`,
      ).rejects.toMatchObject({ code: "23514" });
    }
    await db`update public.event set correct_amount_grosze = ${MAX} where id = ${event.id}`;
  });

  it.skipIf(!hasSupabaseRest)("gives browser roles no guesses, no intake flag and no guest save", async () => {
    const [guest] = await guests(1);
    await insertGuess(guest, 424_242);
    const anonymousHeaders: Record<string, string>[] = [{}, { apikey: "anything" }];
    for (const headers of anonymousHeaders) {
      const rows = await fetch(`${restUrl}/guess?select=*`, { headers });
      const body = await rows.text();
      expect(body).not.toContain("424242");
      if (rows.ok) {
        expect(JSON.parse(body)).toEqual([]);
      }
      const flag = await fetch(`${restUrl}/event?select=guess_intake_open,correct_amount_grosze`, { headers });
      const flagBody = await flag.text();
      if (flag.ok) {
        expect(JSON.parse(flagBody)).toEqual([]);
      }
      const save = await fetch(`${restUrl}/rpc/save_guest_guess`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ p_event_id: event.id, p_guest_id: guest, p_amount_grosze: 1 }),
      });
      expect(save.ok).toBe(false);
      const saveWithPlace = await fetch(`${restUrl}/rpc/save_guest_guess_with_place`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ p_event_id: event.id, p_guest_id: guest, p_amount_grosze: 1, p_predicted_place: 1 }),
      });
      expect(saveWithPlace.ok).toBe(false);
    }
    expect(await guessOf(guest)).toEqual({ amount_grosze: 424_242, entered_by: "guest" });
  });
});
