import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { DbClient } from "@/lib/postgres-client";
import {
  createTestEvent,
  cleanupTestSeating,
  countSnapshots,
  createTestSeating,
  hasLocalDb,
  hasSupabaseRest,
  localDb,
  releaseTestEvent,
  supabaseRestEnv,
  testTag,
  type TestEvent,
  type TestSeating,
} from "./helpers";

function seatDirect(db: DbClient, eventId: number, guestId: number, tableId: number, seat: number, pinned = false) {
  return db`
    insert into public.seat_assignment (event_id, guest_id, table_id, seat, is_pinned)
      values (${eventId}, ${guestId}, ${tableId}, ${seat}, ${pinned})
  `;
}

async function seatsAt(db: DbClient, tableId: number): Promise<number[]> {
  const rows = await db<{ seat: number }[]>`
    select seat from public.seat_assignment where table_id = ${tableId} order by seat
  `;
  return rows.map((row) => row.seat);
}

// The browser never talks to the database, and the seating invariants hold in the database itself (one seat per
// guest, one guest per seat, seats within the table, the S-02 deletion semantics).
describe.skipIf(!hasLocalDb)("seating schema", () => {
  let db: DbClient;
  let event: TestEvent;
  let restUrl: string;
  let seating: TestSeating | null = null;

  beforeAll(async () => {
    db = localDb();
    event = await createTestEvent(db);
    // Supabase's REST API, only for the browser-role probes (they skip without it; removed in phase 4 with Supabase).
    const rest = supabaseRestEnv();
    restUrl = rest ? `${rest.url}/rest/v1` : "";
  });

  afterEach(async () => {
    await cleanupTestSeating(db, seating);
    seating = null;
  });

  afterAll(async () => {
    await releaseTestEvent(db, event);
  });

  async function setup() {
    seating = await createTestSeating(
      db,
      event.id,
      testTag(),
      [
        { seatCount: 8, shape: "round" },
        { seatCount: 6, shape: "rectangular" },
      ],
      3,
    );
    return seating;
  }

  const anonymousHeaders: Record<string, string>[] = [{}, { apikey: "anything" }];

  it
    .skipIf(!hasSupabaseRest)
    .each(["seat_assignment", "seating_snapshot", "seating_snapshot_table", "seating_snapshot_seat"])(
    "does not serve %s rows to anonymous requests",
    async (table) => {
      const { guestIds, tableIds, guestNames } = await setup();
      await seatDirect(db, event.id, guestIds[0], tableIds[0], 1);
      for (const headers of anonymousHeaders) {
        const response = await fetch(`${restUrl}/${table}?select=*`, { headers });
        const body = await response.text();
        expect(body).not.toContain(guestNames[0]);
        if (response.ok) {
          expect(JSON.parse(body)).toEqual([]);
        }
      }
    },
  );

  it.skipIf(!hasSupabaseRest)("does not let anonymous requests seat a guest or publish", async () => {
    const { guestIds, tableIds } = await setup();
    const before = await countSnapshots(db, event.id);
    for (const headers of anonymousHeaders) {
      const seat = await fetch(`${restUrl}/rpc/seat_guest`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ p_event_id: event.id, p_guest_id: guestIds[0], p_table_id: tableIds[0], p_seat: 1 }),
      });
      expect(seat.ok).toBe(false);
      const publish = await fetch(`${restUrl}/rpc/publish_seating`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ p_event_id: event.id }),
      });
      expect(publish.ok).toBe(false);
    }
    expect(await seatsAt(db, tableIds[0])).toEqual([]);
    expect(await countSnapshots(db, event.id)).toBe(before);
  });

  it("gives a guest at most one seat and a seat at most one guest", async () => {
    const { guestIds, tableIds } = await setup();
    const [g1, g2] = guestIds;
    const [t1] = tableIds;
    await seatDirect(db, event.id, g1, t1, 1);
    await expect(seatDirect(db, event.id, g1, t1, 2)).rejects.toMatchObject({ code: "23505" });
    await expect(seatDirect(db, event.id, g2, t1, 1)).rejects.toMatchObject({ code: "23505" });
  });

  it("keeps seats within the table", async () => {
    const { guestIds, tableIds } = await setup();
    await expect(seatDirect(db, event.id, guestIds[0], tableIds[0], 0)).rejects.toMatchObject({ code: "23514" });
    await expect(seatDirect(db, event.id, guestIds[0], tableIds[1], 7)).rejects.toMatchObject({
      message: "SEAT_OUT_OF_RANGE",
    });
  });

  it("unseats guests above a lowered seat count, pinned ones too, and keeps the rest", async () => {
    const { guestIds, tableIds } = await setup();
    const [g1, g2, g3] = guestIds;
    const t1 = tableIds[0];
    await seatDirect(db, event.id, g1, t1, 2);
    await seatDirect(db, event.id, g2, t1, 5, true);
    await seatDirect(db, event.id, g3, t1, 8);
    await db`update public.venue_table set seat_count = 4 where id = ${t1}`;
    expect(await seatsAt(db, t1)).toEqual([2]);
    await db`update public.venue_table set seat_count = 10 where id = ${t1}`;
    expect(await seatsAt(db, t1)).toEqual([2]);
  });

  it("removes the seats of a deleted table (pinned included) and of a deleted guest", async () => {
    const { guestIds, tableIds } = await setup();
    const [g1, g2, g3] = guestIds;
    const [t1, t2] = tableIds;
    await seatDirect(db, event.id, g1, t1, 1, true);
    await seatDirect(db, event.id, g2, t2, 1);
    await seatDirect(db, event.id, g3, t2, 2);
    await db`delete from public.venue_table where id = ${t1}`;
    const left = await db<{ guest_id: number }[]>`
      select guest_id from public.seat_assignment where guest_id = any(${[...guestIds]})
    `;
    expect(left.map((row) => row.guest_id).sort()).toEqual([g2, g3].sort());
    await db`delete from public.guest where id = ${g2}`;
    expect(await seatsAt(db, t2)).toEqual([2]);
  });
});
