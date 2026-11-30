import { compareTableNames } from "@/lib/venue/rules";
import { generateAccessKey, organizerPath, restaurantPath, tvPath } from "@/lib/access";
import { createEvent } from "@/lib/event";
import type { PgClient } from "@/lib/postgres-client";
import { errorMessage, maybeOne, one } from "@/lib/sql";
import { createEventFromTemplate } from "@/lib/templates/service";
import type { EventCardDto, EventSummaryDto, RestaurantEventListDto } from "@/types";
import { eventTiming, partitionEvents, platformToday } from "./dates";
import type { EventLinkKind, ValidEventInput } from "./rules";

// A restaurant's events in the panel (restaurant-events, S-11). Called only after the central guard opened the
// restaurant or the event for the person (panel-api.ts); every query is ALSO filtered by that restaurant's id, so a
// wrong pairing can never read or touch another restaurant's event (it behaves like an unknown one: null /
// "not-found"). DB errors throw. Keys leave this module only as link paths of the card (owners and managers).
//
// Venue templates (venue-templates, S-15) are event rows too (is_template): every query here filters them out —
// listRestaurantEvents is the ONE list query, the others treat a template like an unknown event.

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

interface SummaryRow {
  id: number;
  name: string;
  event_date: string;
  expected_guests: number | null;
  archived_at: string | null;
}

function toSummary(row: SummaryRow, now: Date): EventSummaryDto {
  return {
    id: row.id,
    name: row.name,
    date: row.event_date,
    expectedGuests: row.expected_guests,
    archived: row.archived_at !== null,
    timing: eventTiming(row.event_date, now),
  };
}

// Every event of the restaurant in the three lists of the panel (see partitionEvents).
export async function listRestaurantEvents(
  db: PgClient,
  restaurantId: number,
  now: Date,
): Promise<RestaurantEventListDto> {
  const data = await db<SummaryRow[]>`
    select id, name, event_date, expected_guests, archived_at
      from public.event
      where restaurant_id = ${restaurantId} and is_template = false
      order by event_date, id
  `.catch((error: unknown) => fail("odczytać wydarzeń restauracji", errorMessage(error)));
  const lists = partitionEvents(
    data.map((row) => toSummary(row, now)),
    now,
  );
  return { today: platformToday(now), ...lists };
}

interface CardRow extends SummaryRow {
  venue_leads: boolean;
  organizer_key: string;
  tv_key: string;
  restaurant_key: string;
  restaurant_id: number;
  restaurant_name: string;
}

// The event card, or null when the event is not this restaurant's (or does not exist).
export async function getEventCard(
  db: PgClient,
  restaurantId: number,
  eventId: number,
  now: Date,
): Promise<EventCardDto | null> {
  const [row, guests, rooms] = await Promise.all([
    db<CardRow[]>`
      select e.id, e.name, e.event_date, e.expected_guests, e.archived_at, e.venue_leads, e.organizer_key, e.tv_key,
             e.restaurant_key, e.restaurant_id, r.name as restaurant_name
        from public.event e
        join public.restaurant r on r.id = e.restaurant_id
        where e.id = ${eventId} and e.restaurant_id = ${restaurantId} and e.is_template = false
    `
      .then(maybeOne)
      .catch((error: unknown) => fail("odczytać wydarzenia", errorMessage(error))),
    db<{ count: number }[]>`select count(*) as count from public.guest where event_id = ${eventId}`
      .then(one)
      .catch((error: unknown) => fail("policzyć gości wydarzenia", errorMessage(error))),
    // tv-room-rotation: the room names for the per-room TV links (this event's rooms only).
    db<{ name: string }[]>`select name from public.venue_room where event_id = ${eventId}`.catch((error: unknown) =>
      fail("odczytać sal wydarzenia", errorMessage(error)),
    ),
  ]);
  if (!row) {
    return null;
  }
  return {
    ...toSummary(row, now),
    restaurantId: row.restaurant_id,
    restaurantName: row.restaurant_name,
    archivedAt: row.archived_at,
    venueLeads: row.venue_leads,
    guestCount: guests.count,
    links: {
      organizer: organizerPath(row.organizer_key),
      tv: tvPath(row.tv_key),
      restaurant: restaurantPath(row.restaurant_key),
    },
    rooms: rooms.map((room) => room.name).sort(compareTableNames),
  };
}

export type CreateRestaurantEventResult =
  { status: "created"; event: EventCardDto } | { status: "restaurant-not-found" };

// A new event of the restaurant (with the starter question base, like every new event). The input is validated.
// venue-templates (S-15): with `templateId` the event starts with a copy of that template's venue (one transaction);
// a template of another restaurant or an unknown one → "restaurant-not-found" (the route's identical 404).
export async function createRestaurantEvent(
  db: PgClient,
  restaurantId: number,
  input: { name: string; date: string; expectedGuests: number | null; templateId?: number | null },
  now: Date,
): Promise<CreateRestaurantEventResult> {
  let eventId: number;
  if (input.templateId !== undefined && input.templateId !== null) {
    const fromTemplate = await createEventFromTemplate(db, restaurantId, input.templateId, {
      name: input.name,
      date: input.date,
      expectedGuests: input.expectedGuests,
    });
    if (fromTemplate.status !== "created") {
      return { status: "restaurant-not-found" };
    }
    eventId = fromTemplate.eventId;
  } else {
    const created = await createEvent(db, {
      restaurantId,
      name: input.name,
      date: input.date,
      expectedGuests: input.expectedGuests,
    });
    if (created.status !== "created") {
      return { status: "restaurant-not-found" };
    }
    eventId = created.event.id;
  }
  const card = await getEventCard(db, restaurantId, eventId, now);
  if (!card) {
    // Deleted between the insert and the read (another tab): nothing to show, like an unknown restaurant.
    return { status: "restaurant-not-found" };
  }
  return { status: "created", event: card };
}

export interface EventPatch extends ValidEventInput {
  archived?: boolean;
  // client-restaurant-split (S-14): „Lokal prowadzi”.
  venueLeads?: boolean;
}

// Edits the event's name, date or expected guests and archives (archived_at = now) or restores it.
export async function updateEvent(
  db: PgClient,
  restaurantId: number,
  eventId: number,
  patch: EventPatch,
): Promise<"updated" | "not-found"> {
  const values: Record<string, string | number | boolean | null> = {};
  if (patch.name !== undefined) {
    values.name = patch.name;
  }
  if (patch.date !== undefined) {
    values.event_date = patch.date;
  }
  if (patch.expectedGuests !== undefined) {
    values.expected_guests = patch.expectedGuests;
  }
  if (patch.archived !== undefined) {
    values.archived_at = patch.archived ? new Date().toISOString() : null;
  }
  if (patch.venueLeads !== undefined) {
    values.venue_leads = patch.venueLeads;
  }
  // An empty patch (the route never sends one) changed no row over PostgREST either.
  if (Object.keys(values).length === 0) {
    return "not-found";
  }
  const data = await db`
    update public.event
      set ${db(values)}
      where id = ${eventId} and restaurant_id = ${restaurantId} and is_template = false
      returning id
  `.catch((error: unknown) => fail("zapisać wydarzenia", errorMessage(error)));
  return data.length > 0 ? "updated" : "not-found";
}

// A fresh key for one of the event's links: the old link opens nothing from the next request on (the middleware
// resolves keys per request). Guests' personal links are never touched.
export async function rotateEventKey(
  db: PgClient,
  restaurantId: number,
  eventId: number,
  kind: EventLinkKind,
): Promise<"rotated" | "not-found"> {
  const key = generateAccessKey();
  const column = kind === "organizer" ? "organizer_key" : kind === "tv" ? "tv_key" : "restaurant_key";
  const data = await db`
    update public.event
      set ${db(column)} = ${key}
      where id = ${eventId} and restaurant_id = ${restaurantId} and is_template = false
      returning id
  `.catch((error: unknown) => fail("wymienić linku wydarzenia", errorMessage(error)));
  return data.length > 0 ? "rotated" : "not-found";
}

// Deletes the event permanently: every row of it goes with it (ON DELETE CASCADE, multi-tenant-events), and with it
// every link (client, TV, tablet, guests). Never touches another event.
export async function deleteEvent(
  db: PgClient,
  restaurantId: number,
  eventId: number,
): Promise<"deleted" | "not-found"> {
  const data = await db`
    delete from public.event
      where id = ${eventId} and restaurant_id = ${restaurantId} and is_template = false
      returning id
  `.catch((error: unknown) => fail("usunąć wydarzenia", errorMessage(error)));
  return data.length > 0 ? "deleted" : "not-found";
}
