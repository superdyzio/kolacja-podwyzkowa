import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveAccess } from "@/lib/access";
import { createRestaurant, type RestaurantDto } from "@/lib/event";
import {
  createRestaurantEvent,
  deleteEvent,
  getEventCard,
  listRestaurantEvents,
  platformToday,
  rotateEventKey,
  updateEvent,
} from "@/lib/events";
import { saveGuessByOrganizer } from "@/lib/guesses";
import { createGroup } from "@/lib/guests";
import { addDrinkItem, addOrderItem } from "@/lib/orders";
import type { DbClient } from "@/lib/postgres-client";
import { publishSeating, seatGuest } from "@/lib/seating";
import { one } from "@/lib/sql";
import type { EventCardDto } from "@/types";
import { createTestSeating, hasLocalDb, localDb, readEventKeys, testTag } from "./helpers";

// A restaurant's events (restaurant-events, S-11) against the local DB: create, list, card, edit, archive, rotate and
// delete, always scoped by the restaurant. The suite creates two restaurants of its own and deletes them with every
// event in them at the end; it never reads or touches other events.
const EVENT_TABLES = [
  "guest",
  "guest_group",
  "venue_room",
  "venue_table",
  "seat_assignment",
  "seating_snapshot",
  "guess",
  "question",
  "order_item",
  "drink_item",
] as const;

describe.skipIf(!hasLocalDb)("restaurant events", () => {
  let db: DbClient;
  let restaurant: RestaurantDto;
  let other: RestaurantDto;
  const tag = testTag();
  // 13:00 on 10 November 2026 in Warsaw.
  const now = new Date("2026-11-10T12:00:00Z");

  async function countRows(table: (typeof EVENT_TABLES)[number], eventId: number): Promise<number> {
    const { count } = one(
      await db<{ count: number }[]>`select count(*) as count from public.${db(table)} where event_id = ${eventId}`,
    );
    return count;
  }

  async function create(name: string, date: string, expectedGuests: number | null = null): Promise<EventCardDto> {
    const result = await createRestaurantEvent(
      localDb(),
      restaurant.id,
      { name: `${name} ${tag}`, date, expectedGuests },
      now,
    );
    if (result.status !== "created") {
      throw new Error("Nie udało się utworzyć wydarzenia testowego.");
    }
    return result.event;
  }

  beforeAll(async () => {
    db = localDb();
    restaurant = await createRestaurant(localDb(), `Restauracja wydarzeń ${tag}`);
    other = await createRestaurant(localDb(), `Restauracja obca ${tag}`);
  });

  afterAll(async () => {
    const ids = [restaurant.id, other.id].filter((id) => typeof id === "number");
    await db`delete from public.event where restaurant_id = any(${ids})`;
    await db`delete from public.restaurant where id = any(${ids})`;
  });

  it("creates an event with its date and expected guests, the starter questions and three fresh links", async () => {
    const card = await create("Wigilia firmy", "2026-12-12", 80);
    expect(card).toMatchObject({
      name: `Wigilia firmy ${tag}`,
      date: "2026-12-12",
      expectedGuests: 80,
      archived: false,
      archivedAt: null,
      timing: "upcoming",
      restaurantId: restaurant.id,
      restaurantName: restaurant.name,
      guestCount: 0,
    });
    const keys = await readEventKeys(db, card.id);
    expect(card.links).toEqual({
      organizer: `/o/${keys.organizerKey}`,
      tv: `/tv/${keys.tvKey}`,
      restaurant: `/r/${keys.restaurantKey}`,
    });
    expect(await countRows("question", card.id)).toBe(90);
  });

  it("refuses an unknown restaurant without creating anything", async () => {
    const result = await createRestaurantEvent(
      localDb(),
      2_000_000_000,
      { name: `Nikt ${tag}`, date: "2026-12-12", expectedGuests: null },
      now,
    );
    expect(result).toEqual({ status: "restaurant-not-found" });
  });

  it("gives an event created without a date today's date in Warsaw (the column default)", async () => {
    const data = one(
      await db<{ id: number; event_date: string; expected_guests: number | null; archived_at: string | null }[]>`
        insert into public.event ${db({ restaurant_id: restaurant.id, name: `Bez daty ${tag}` })}
        returning id, event_date, expected_guests, archived_at
      `,
    );
    expect(data.event_date).toBe(platformToday(new Date()));
    expect(data.expected_guests).toBeNull();
    expect(data.archived_at).toBeNull();
    await db`delete from public.event where id = ${data.id}`;
  });

  it("lists upcoming (today first), past and archived events of the restaurant only", async () => {
    const today = await create("Dziś", "2026-11-10");
    const past = await create("Urodziny", "2026-10-01", 30);
    const archived = await create("Komunia", "2027-05-01");
    expect(await updateEvent(localDb(), restaurant.id, archived.id, { archived: true })).toBe("updated");
    const foreign = await createRestaurantEvent(
      localDb(),
      other.id,
      { name: `Obce ${tag}`, date: "2026-11-10", expectedGuests: null },
      now,
    );
    expect(foreign.status).toBe("created");

    const lists = await listRestaurantEvents(localDb(), restaurant.id, now);
    expect(lists.today).toBe("2026-11-10");
    const upcomingIds = lists.upcoming.map((event) => event.id);
    expect(upcomingIds[0]).toBe(today.id);
    expect(lists.upcoming.find((event) => event.id === today.id)?.timing).toBe("today");
    expect(lists.past.map((event) => event.id)).toEqual([past.id]);
    expect(lists.archived.map((event) => event.id)).toEqual([archived.id]);
    expect(lists.archived[0]).toMatchObject({ archived: true, timing: "upcoming" });
    const all = [...lists.upcoming, ...lists.past, ...lists.archived];
    expect(all.some((event) => event.name.startsWith("Obce"))).toBe(false);
    expect(Object.keys(lists.upcoming[0] ?? {}).sort()).toEqual(
      ["archived", "date", "expectedGuests", "id", "name", "timing"].sort(),
    );
  });

  it("edits, archives and restores an event without touching its links", async () => {
    const card = await create("Do edycji", "2026-12-01", 50);
    expect(
      await updateEvent(localDb(), restaurant.id, card.id, {
        name: `Po edycji ${tag}`,
        date: "2026-12-02",
        expectedGuests: null,
      }),
    ).toBe("updated");
    expect(await updateEvent(localDb(), restaurant.id, card.id, { archived: true })).toBe("updated");
    const archived = await getEventCard(localDb(), restaurant.id, card.id, now);
    expect(archived).toMatchObject({ name: `Po edycji ${tag}`, date: "2026-12-02", expectedGuests: null });
    expect(archived?.archived).toBe(true);
    expect(archived?.archivedAt).not.toBeNull();
    expect(archived?.links).toEqual(card.links);
    expect(await updateEvent(localDb(), restaurant.id, card.id, { archived: false })).toBe("updated");
    const restored = await getEventCard(localDb(), restaurant.id, card.id, now);
    expect(restored?.archived).toBe(false);
    expect(restored?.archivedAt).toBeNull();
    expect(restored?.links).toEqual(card.links);
  });

  it("replaces exactly one link per call: the old key opens nothing, the new one opens the event", async () => {
    const card = await create("Linki", "2026-12-03");
    const before = await readEventKeys(db, card.id);

    expect(await rotateEventKey(localDb(), restaurant.id, card.id, "organizer")).toBe("rotated");
    const afterOrganizer = await readEventKeys(db, card.id);
    expect(afterOrganizer.organizerKey).not.toBe(before.organizerKey);
    expect(afterOrganizer.tvKey).toBe(before.tvKey);
    expect(afterOrganizer.restaurantKey).toBe(before.restaurantKey);
    expect(await resolveAccess(localDb(), "organizer", before.organizerKey)).toBeNull();
    expect((await resolveAccess(localDb(), "organizer", afterOrganizer.organizerKey))?.event.id).toBe(card.id);

    expect(await rotateEventKey(localDb(), restaurant.id, card.id, "tv")).toBe("rotated");
    const afterTv = await readEventKeys(db, card.id);
    expect(afterTv.tvKey).not.toBe(before.tvKey);
    expect(afterTv.organizerKey).toBe(afterOrganizer.organizerKey);
    expect(await resolveAccess(localDb(), "tv", before.tvKey)).toBeNull();
    expect((await resolveAccess(localDb(), "tv", afterTv.tvKey))?.event.id).toBe(card.id);

    expect(await rotateEventKey(localDb(), restaurant.id, card.id, "restaurant")).toBe("rotated");
    const afterRestaurant = await readEventKeys(db, card.id);
    expect(afterRestaurant.restaurantKey).not.toBe(before.restaurantKey);
    expect(afterRestaurant.tvKey).toBe(afterTv.tvKey);
    expect(await resolveAccess(localDb(), "restaurant", before.restaurantKey)).toBeNull();
    expect((await resolveAccess(localDb(), "restaurant", afterRestaurant.restaurantKey))?.event.id).toBe(card.id);
  });

  it("treats another restaurant's event like an unknown one and changes nothing", async () => {
    const card = await create("Cudze", "2026-12-04", 10);
    const keys = await readEventKeys(db, card.id);
    expect(await getEventCard(localDb(), other.id, card.id, now)).toBeNull();
    expect(await getEventCard(localDb(), restaurant.id, 2_000_000_000, now)).toBeNull();
    expect(await updateEvent(localDb(), other.id, card.id, { name: "Przejęte", archived: true })).toBe("not-found");
    expect(await rotateEventKey(localDb(), other.id, card.id, "organizer")).toBe("not-found");
    expect(await deleteEvent(localDb(), other.id, card.id)).toBe("not-found");
    expect(await deleteEvent(localDb(), restaurant.id, 2_000_000_000)).toBe("not-found");
    expect(await getEventCard(localDb(), restaurant.id, card.id, now)).toEqual(card);
    expect(await readEventKeys(db, card.id)).toEqual(keys);
  });

  it("deletes a populated event with every row in it and leaves its neighbours untouched", async () => {
    const doomed = await create("Do usunięcia", "2026-12-05");
    const neighbour = await create("Sąsiad", "2026-12-05");
    const foreign = await createRestaurantEvent(
      localDb(),
      other.id,
      { name: `Obce sąsiednie ${tag}`, date: "2026-12-05", expectedGuests: null },
      now,
    );
    if (foreign.status !== "created") {
      throw new Error("Nie udało się utworzyć obcego wydarzenia.");
    }

    // Fill the doomed event: room, tables, guests, a group, seats, a published snapshot, a guess, an order and a drink.
    const seating = await createTestSeating(db, doomed.id, tag, [{ seatCount: 4, shape: "round" }], 3);
    const [table] = seating.tableIds;
    const [first, second] = seating.guestIds;
    expect((await createGroup(localDb(), doomed.id, [first, second])).status).toBe("created");
    expect((await seatGuest(localDb(), doomed.id, first, table, 1)).status).toBe("seated");
    expect((await seatGuest(localDb(), doomed.id, second, table, 2)).status).toBe("seated");
    const published = await publishSeating(localDb(), doomed.id);
    expect(published.status).toBe("published");
    expect((await saveGuessByOrganizer(localDb(), doomed.id, first, 150_000)).status).toBe("saved");
    expect(
      (
        await addOrderItem(localDb(), doomed.id, {
          name: `Rosół ${tag}`,
          note: null,
          quantity: 2,
          unitPriceGrosze: 1800,
          assignment: { guestId: first },
        })
      ).status,
    ).toBe("added");
    expect(
      (await addDrinkItem(localDb(), doomed.id, { name: `Woda ${tag}`, quantity: 3, unitPriceGrosze: 900 })).status,
    ).toBe("added");
    // Also something in the neighbour, which must survive.
    await createTestSeating(db, neighbour.id, `${tag}n`, [{ seatCount: 2, shape: "round" }], 2);

    for (const table of EVENT_TABLES) {
      if (["guest", "venue_room", "venue_table", "seat_assignment", "question"].includes(table)) {
        expect(await countRows(table, doomed.id)).toBeGreaterThan(0);
      }
    }
    const neighbourBefore = await Promise.all(EVENT_TABLES.map((table) => countRows(table, neighbour.id)));
    const foreignBefore = await Promise.all(EVENT_TABLES.map((table) => countRows(table, foreign.event.id)));
    const neighbourCard = await getEventCard(localDb(), restaurant.id, neighbour.id, now);
    const foreignCard = await getEventCard(localDb(), other.id, foreign.event.id, now);
    const doomedKeys = await readEventKeys(db, doomed.id);

    expect(await deleteEvent(localDb(), restaurant.id, doomed.id)).toBe("deleted");

    for (const table of EVENT_TABLES) {
      expect(await countRows(table, doomed.id)).toBe(0);
    }
    const snapshotSeats = one(
      await db<{ count: number }[]>`
        select count(*) as count from public.seating_snapshot_seat
        where snapshot_id = ${published.status === "published" ? published.snapshotId : -1}
      `,
    );
    expect(snapshotSeats.count).toBe(0);
    expect(await getEventCard(localDb(), restaurant.id, doomed.id, now)).toBeNull();
    expect(await resolveAccess(localDb(), "organizer", doomedKeys.organizerKey)).toBeNull();
    expect(await resolveAccess(localDb(), "tv", doomedKeys.tvKey)).toBeNull();
    expect(await resolveAccess(localDb(), "restaurant", doomedKeys.restaurantKey)).toBeNull();
    expect(await deleteEvent(localDb(), restaurant.id, doomed.id)).toBe("not-found");

    expect(await Promise.all(EVENT_TABLES.map((table) => countRows(table, neighbour.id)))).toEqual(neighbourBefore);
    expect(await Promise.all(EVENT_TABLES.map((table) => countRows(table, foreign.event.id)))).toEqual(foreignBefore);
    expect(await getEventCard(localDb(), restaurant.id, neighbour.id, now)).toEqual(neighbourCard);
    expect(await getEventCard(localDb(), other.id, foreign.event.id, now)).toEqual(foreignCard);
  });
});
