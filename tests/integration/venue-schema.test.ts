import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DbClient } from "@/lib/postgres-client";
import { one } from "@/lib/sql";
import {
  createTestEvent,
  hasLocalDb,
  hasSupabaseRest,
  localDb,
  releaseTestEvent,
  supabaseRestEnv,
  testTag,
  type TestEvent,
} from "./helpers";

// The browser never talks to the database: anonymous REST requests must not see the plan, rooms or tables, and
// must not be able to create a room.
describe.skipIf(!hasLocalDb)("venue schema is closed to browser roles", () => {
  let db: DbClient;
  let event: TestEvent;
  let restUrl: string;
  const tag = testTag();
  const roomName = `Anon sala ${tag}`;
  const tableName = `Anon ${tag}`;
  let roomId: number | null = null;

  beforeAll(async () => {
    db = localDb();
    event = await createTestEvent(db);
    // Supabase's REST API, only for the browser-role probes (they skip without it; removed in phase 4 with Supabase).
    const rest = supabaseRestEnv();
    restUrl = rest ? `${rest.url}/rest/v1` : "";

    const room = one(
      await db<{ id: number }[]>`
        insert into public.venue_room ${db({ event_id: event.id, name: roomName })} returning id
      `,
    );
    roomId = room.id;
    await db`
      insert into public.venue_table ${db({
        event_id: event.id,
        room_id: room.id,
        name: tableName,
        seat_count: 8,
        shape: "round",
        pos_x: 0.5,
        pos_y: 0.5,
      })}
    `;
  });

  afterAll(async () => {
    if (roomId !== null) {
      // The table goes with its room.
      await db`delete from public.venue_room where id = ${roomId}`;
    }
    await releaseTestEvent(db, event);
  });

  const anonymousHeaders: Record<string, string>[] = [{}, { apikey: "anything" }];

  it.skipIf(!hasSupabaseRest).each(["venue_plan", "venue_room", "venue_table"])(
    "does not serve %s rows to anonymous requests",
    async (table) => {
      for (const headers of anonymousHeaders) {
        const response = await fetch(`${restUrl}/${table}?select=*`, { headers });
        const body = await response.text();
        expect(body).not.toContain(roomName);
        expect(body).not.toContain(tableName);
        if (response.ok) {
          expect(JSON.parse(body)).toEqual([]);
        }
      }
    },
  );

  it.skipIf(!hasSupabaseRest)("does not let anonymous requests create a room", async () => {
    const intruder = `Intruz ${tag}`;
    for (const headers of anonymousHeaders) {
      const response = await fetch(`${restUrl}/venue_room`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: intruder }),
      });
      expect(response.ok).toBe(false);
    }
    const data = await db<{ id: number }[]>`select id from public.venue_room where name = ${intruder}`;
    expect([...data]).toEqual([]);
  });
});
