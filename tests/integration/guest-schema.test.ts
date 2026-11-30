import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DbClient } from "@/lib/postgres-client";
import { rpcValue } from "@/lib/sql";
import {
  createTestEvent,
  deleteTestGuests,
  hasLocalDb,
  hasSupabaseRest,
  localDb,
  releaseTestEvent,
  supabaseRestEnv,
  testTag,
  type TestEvent,
} from "./helpers";

// The browser never talks to the database: anonymous REST requests must not see guests or groups, and must not be
// able to create a group through the RPC endpoint.
describe.skipIf(!hasLocalDb)("guest schema is closed to browser roles", () => {
  let db: DbClient;
  let event: TestEvent;
  let restUrl: string;
  const tag = testTag();
  const names = [`Anon ${tag} A`, `Anon ${tag} B`, `Anon ${tag} C`, `Anon ${tag} D`];
  let ids: number[] = [];

  beforeAll(async () => {
    db = localDb();
    event = await createTestEvent(db);
    // Supabase's REST API, only for the browser-role probes (they skip without it; removed in phase 4 with Supabase).
    const rest = supabaseRestEnv();
    restUrl = rest ? `${rest.url}/rest/v1` : "";

    const data = await db<{ id: number; display_name: string }[]>`
      insert into public.guest ${db(
        names.map((display_name) => ({ event_id: event.id, display_name })),
        "event_id",
        "display_name",
      )}
      returning id, display_name
    `;
    ids = names.map((name) => {
      const row = data.find((candidate) => candidate.display_name === name);
      if (!row) {
        throw new Error(`missing test guest ${name}`);
      }
      return row.id;
    });
    // The first two form a group so guest_group has a row to (not) leak.
    await rpcValue(db, "create_guest_group", { p_event_id: event.id, p_guest_ids: [ids[0], ids[1]] });
  });

  afterAll(async () => {
    await deleteTestGuests(db, ids);
    await releaseTestEvent(db, event);
  });

  const anonymousHeaders: Record<string, string>[] = [{}, { apikey: "anything" }];

  it.skipIf(!hasSupabaseRest).each(["guest", "guest_group"])(
    "does not serve %s rows to anonymous requests",
    async (table) => {
      for (const headers of anonymousHeaders) {
        const response = await fetch(`${restUrl}/${table}?select=*`, { headers });
        const body = await response.text();
        for (const name of names) {
          expect(body).not.toContain(name);
        }
        if (response.ok) {
          expect(JSON.parse(body)).toEqual([]);
        }
      }
    },
  );

  it.skipIf(!hasSupabaseRest)("does not let anonymous requests create a group", async () => {
    for (const headers of anonymousHeaders) {
      const response = await fetch(`${restUrl}/rpc/create_guest_group`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ p_event_id: event.id, p_guest_ids: [ids[2], ids[3]] }),
      });
      expect(response.ok).toBe(false);
    }
    const data = await db<{ group_id: number | null }[]>`
      select group_id from public.guest where id = any(${[ids[2], ids[3]]})
    `;
    expect(data.map((row) => row.group_id)).toEqual([null, null]);
  });
});
