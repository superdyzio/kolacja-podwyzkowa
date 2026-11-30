import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { updateGuest } from "@/lib/guests";
import type { DbClient } from "@/lib/postgres-client";
import { one } from "@/lib/sql";
import {
  drawPersonOnTv,
  getTvScreen,
  getTvScreenVersion,
  getTvSpotlight,
  hideTvSpotlight,
  showOnTv,
} from "@/lib/tv-spotlight";
import {
  createTestEvent,
  createTestGuests,
  deleteTestGuests,
  hasLocalDb,
  hasSupabaseRest,
  localDb,
  releaseTestEvent,
  supabaseRestEnv,
  testTag,
  type TestEvent,
} from "./helpers";

// The TV spotlight (tv-spotlight) against the local DB, on the suite's own event (multi-tenant-events: one spotlight
// per event); the guests a test creates are deleted again.
describe.skipIf(!hasLocalDb)("TV spotlight", () => {
  let db: DbClient;
  let event: TestEvent;
  let restUrl: string;
  const guestIds: number[] = [];

  async function rowCount(): Promise<number> {
    return one(
      await db<{ count: number }[]>`select count(*) as count from public.tv_spotlight where event_id = ${event.id}`,
    ).count;
  }

  beforeAll(async () => {
    db = localDb();
    event = await createTestEvent(db);
    // Supabase's REST API, only for the browser-role probes (they skip without it; removed in phase 4 with Supabase).
    const rest = supabaseRestEnv();
    restUrl = rest ? `${rest.url}/rest/v1` : "";
  });

  afterEach(async () => {
    await deleteTestGuests(db, guestIds.splice(0));
  });

  afterAll(async () => {
    await releaseTestEvent(db, event);
  });

  it("shows a question, replaces it with a topic and hides it; every show is a new TV version", async () => {
    await hideTvSpotlight(localDb(), event.id);
    const plan = await getTvScreen(localDb(), event.id);
    expect(plan.spotlight).toBeNull();
    expect(plan.version.endsWith(".0")).toBe(true);
    expect(await getTvScreenVersion(localDb(), event.id)).toBe(plan.version);

    const question = await showOnTv(localDb(), event.id, "question", "  Co  było najlepsze w tym roku?  ");
    expect(question).toMatchObject({
      status: "shown",
      spotlight: { kind: "question", text: "Co było najlepsze w tym roku?" },
    });
    const withQuestion = await getTvScreen(localDb(), event.id);
    expect(withQuestion.spotlight).toEqual(question.status === "shown" ? question.spotlight : null);
    expect(withQuestion.version).not.toBe(plan.version);
    expect(await getTvScreenVersion(localDb(), event.id)).toBe(withQuestion.version);
    // The seating part of the token is untouched.
    expect(withQuestion.version.split(".").slice(0, 2)).toEqual(plan.version.split(".").slice(0, 2));

    await showOnTv(localDb(), event.id, "topic", "Najdziwniejsze jedzenie z podróży");
    const withTopic = await getTvScreen(localDb(), event.id);
    expect(withTopic.spotlight).toMatchObject({ kind: "topic", text: "Najdziwniejsze jedzenie z podróży" });
    expect(withTopic.version).not.toBe(withQuestion.version);
    expect(await rowCount()).toBe(1);

    // The same text again is still a new show.
    await showOnTv(localDb(), event.id, "topic", "Najdziwniejsze jedzenie z podróży");
    expect(await getTvScreenVersion(localDb(), event.id)).not.toBe(withTopic.version);

    await hideTvSpotlight(localDb(), event.id);
    expect(await getTvSpotlight(localDb(), event.id)).toBeNull();
    expect(await rowCount()).toBe(0);
    expect(await getTvScreenVersion(localDb(), event.id)).toBe(plan.version);
  });

  it("refuses an empty or too long text and keeps what was shown", async () => {
    await showOnTv(localDb(), event.id, "question", "Zostaje na ekranie?");
    expect(await showOnTv(localDb(), event.id, "question", " \n ")).toEqual({ status: "invalid" });
    expect(await showOnTv(localDb(), event.id, "topic", "a".repeat(301))).toEqual({ status: "invalid" });
    expect(await getTvSpotlight(localDb(), event.id)).toMatchObject({ kind: "question", text: "Zostaje na ekranie?" });
  });

  it("draws only present guests and never the person on the TV right now", async () => {
    const { ids, names } = await createTestGuests(db, event.id, testTag(), 2);
    guestIds.push(...ids);
    const [, absentId] = ids;
    await updateGuest(localDb(), event.id, absentId, { isAbsent: true });
    const present = await db<{ display_name: string }[]>`
      select display_name from public.guest where event_id = ${event.id} and is_absent = false
    `;
    const presentNames = new Set(present.map((guest) => guest.display_name));
    expect(presentNames.has(names[1] ?? "")).toBe(false);

    let previous: string | null = null;
    for (let draw = 0; draw < 15; draw++) {
      const result = await drawPersonOnTv(localDb(), event.id);
      if (result.status !== "shown") {
        throw new Error("expected a drawn guest");
      }
      expect(result.spotlight.kind).toBe("person");
      expect(presentNames.has(result.spotlight.text)).toBe(true);
      if (presentNames.size > 1) {
        expect(result.spotlight.text).not.toBe(previous);
      }
      previous = result.spotlight.text;
    }
    expect(await rowCount()).toBe(1);
  });

  it.skipIf(!hasSupabaseRest)("gives browser roles nothing", async () => {
    await showOnTv(localDb(), event.id, "question", "Widać mnie bez klucza?");
    for (const headers of [{}, { apikey: "anything" }] as Record<string, string>[]) {
      const rows = await fetch(`${restUrl}/tv_spotlight?select=*`, { headers });
      if (rows.ok) {
        expect(await rows.json()).toEqual([]);
      }
      const insert = await fetch(`${restUrl}/tv_spotlight`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "question", text: "Wstrzyknięte" }),
      });
      expect(insert.ok).toBe(false);
    }
  });
});
