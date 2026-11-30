import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { DbClient } from "@/lib/postgres-client";
import { errorMessage, maybeOne, sqlState } from "@/lib/sql";
import {
  createTestEvent,
  deleteTestQuestions,
  hasLocalDb,
  hasSupabaseRest,
  localDb,
  releaseTestEvent,
  supabaseRestEnv,
  testTag,
  type TestEvent,
} from "./helpers";

// The question schema (S-07) against the local DB: category and text checks, case-insensitive uniqueness across
// categories through the generated text_key, the upsert-ignore the services rely on, and nothing for browser roles.
// Only the test's own (tagged) questions are touched; the event's real questions are left alone.
describe.skipIf(!hasLocalDb)("question schema", () => {
  let db: DbClient;
  let event: TestEvent;
  let restUrl: string;
  const tag = testTag();
  const created: number[] = [];

  const tagged = (text: string) => `${text} ${tag}?`;

  beforeAll(async () => {
    db = localDb();
    event = await createTestEvent(db);
    // Supabase's REST API, only for the browser-role probes (they skip without it; removed in phase 4 with Supabase).
    const rest = supabaseRestEnv();
    restUrl = rest ? `${rest.url}/rest/v1` : "";
  });

  afterEach(async () => {
    await deleteTestQuestions(db, created.splice(0));
  });

  afterAll(async () => {
    await releaseTestEvent(db, event);
  });

  // The inserted row, or the SQLSTATE the insert failed with.
  async function insert(category: string, text: string) {
    try {
      const data = maybeOne(
        await db<{ id: number; text_key: string }[]>`
          insert into public.question ${db({ event_id: event.id, category, text })} returning id, text_key
        `,
      );
      if (data) {
        created.push(data.id);
      }
      return { data, error: null };
    } catch (error) {
      return { data: null, error: { code: sqlState(error), message: errorMessage(error) } };
    }
  }

  it("stores a question with its lowercase key", async () => {
    const { data, error } = await insert("generyczne", tagged("Żółta ŁÓDŹ czy zielona"));
    expect(error).toBeNull();
    expect(data?.text_key).toBe(tagged("żółta łódź czy zielona"));
  });

  it("refuses unknown categories and text outside the format", async () => {
    const bad: [string, string][] = [
      ["polityczne", tagged("Nieznana kategoria")],
      ["generyczne", "Abc?"],
      ["generyczne", `${"x".repeat(300)}?`],
      ["generyczne", ` ${tagged("Spacja na początku")}`],
      ["generyczne", tagged("Dwie  spacje")],
      ["generyczne", tagged("Nowa\nlinia")],
    ];
    for (const [category, text] of bad) {
      const { error } = await insert(category, text);
      expect(error?.code, `${category}: ${text}`).toBe("23514");
    }
    const { error } = await insert("refleksyjne", "x".repeat(300));
    expect(error).toBeNull();
  });

  it("keeps a text unique across categories, regardless of letter case", async () => {
    expect((await insert("kontrowersyjne", tagged("Pytanie testowe"))).error).toBeNull();
    const { error } = await insert("refleksyjne", tagged("PYTANIE TESTOWE"));
    expect(error?.code).toBe("23505");
  });

  it("upsert with ignoreDuplicates returns only the rows it really added", async () => {
    expect((await insert("generyczne", tagged("Już jest"))).error).toBeNull();
    const rows = [
      { event_id: event.id, category: "generyczne", text: tagged("już JEST") },
      { event_id: event.id, category: "refleksyjne", text: tagged("Nowe") },
    ];
    const data = await db<{ id: number; category: string; text: string }[]>`
      insert into public.question ${db(rows, "event_id", "category", "text")}
      on conflict (event_id, text_key) do nothing
      returning id, category, text
    `;
    created.push(...data.map((row) => row.id));
    expect(data.map((row) => row.text)).toEqual([tagged("Nowe")]);
  });

  it.skipIf(!hasSupabaseRest)("gives browser roles no questions", async () => {
    expect((await insert("generyczne", tagged("Tajne pytanie"))).error).toBeNull();
    const anonymousHeaders: Record<string, string>[] = [{}, { apikey: "anything" }];
    for (const headers of anonymousHeaders) {
      const rows = await fetch(`${restUrl}/question?select=*`, { headers });
      const body = await rows.text();
      expect(body).not.toContain(tag);
      if (rows.ok) {
        expect(JSON.parse(body)).toEqual([]);
      }
      const write = await fetch(`${restUrl}/question`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ category: "generyczne", text: tagged("Od przeglądarki") }),
      });
      expect(write.ok).toBe(false);
    }
    const data = await db<{ id: number }[]>`select id from public.question where text = ${tagged("Od przeglądarki")}`;
    expect([...data]).toEqual([]);
  });
});
