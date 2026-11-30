import type { DbClient } from "@/lib/postgres-client";
import { loadStarterQuestions } from "@/lib/questions/service";
import { errorMessage, one, sqlState } from "@/lib/sql";

// Restaurants and their events (multi-tenant-events). Every event belongs to exactly one restaurant; its organizer,
// TV and restaurant link keys come from column defaults (18 random bytes in base64url), so creating an event is one
// plain insert. Functions take the client as a parameter so they can be tested against the local DB without Astro.
// DB errors always throw: a broken DB must never look like "no event" or "no access".
//
// The restaurant panel creates events through createEvent (restaurant-events, S-11: src/lib/events/service.ts), as do
// the integration tests; the scripts (npm run event:create, smoke, demo) insert the same rows straight in Postgres
// (scripts/lib/platform.mjs). An event without a date gets today's (Europe/Warsaw) from the column default.

const FOREIGN_KEY_VIOLATION = "23503";

export interface RestaurantDto {
  id: number;
  name: string;
}

export interface CreatedEventDto {
  id: number;
  name: string;
  organizerKey: string;
  tvKey: string;
  restaurantKey: string;
}

export type CreateEventResult = { status: "created"; event: CreatedEventDto } | { status: "restaurant-not-found" };

export async function createRestaurant(db: DbClient, name: string): Promise<RestaurantDto> {
  const data = await db<RestaurantDto[]>`
    insert into public.restaurant (name) values (${name.trim()}) returning id, name
  `
    .then(one)
    .catch((error: unknown) => {
      throw new Error(`Nie udało się utworzyć restauracji: ${errorMessage(error)}`);
    });
  return { id: data.id, name: data.name };
}

interface CreatedEventRow {
  id: number;
  name: string;
  organizer_key: string;
  tv_key: string;
  restaurant_key: string;
}

// Creates an event of the restaurant and loads the starter question base into it (S-07). `date` ("YYYY-MM-DD") and
// `expectedGuests` are optional (restaurant-events): omitted, the DB defaults apply (today, none).
export async function createEvent(
  db: DbClient,
  {
    restaurantId,
    name,
    date,
    expectedGuests,
  }: { restaurantId: number; name: string; date?: string; expectedGuests?: number | null },
): Promise<CreateEventResult> {
  // An omitted date or size is left out of the column list, so the column defaults apply (never a null).
  const values: Record<string, string | number | null> = { restaurant_id: restaurantId, name: name.trim() };
  if (date !== undefined) {
    values.event_date = date;
  }
  if (expectedGuests !== undefined) {
    values.expected_guests = expectedGuests;
  }
  // The message only (no `cause`): a PostgresError's `detail` would carry the failing row — the event's keys — into
  // the server log.
  const data = await db<CreatedEventRow[]>`
    insert into public.event ${db(values)}
      returning id, name, organizer_key, tv_key, restaurant_key
  `
    .then(one)
    .catch((error: unknown) => {
      if (sqlState(error) === FOREIGN_KEY_VIOLATION) {
        return null;
      }
      throw new Error(`Nie udało się utworzyć wydarzenia: ${errorMessage(error)}`);
    });
  if (!data) {
    return { status: "restaurant-not-found" };
  }

  // Best effort, as before: the organizer can load the base later („Wczytaj bazę startową”).
  try {
    await loadStarterQuestions(db, data.id);
  } catch (seedError) {
    // eslint-disable-next-line no-console -- the only trace of a failed seed (server logs); the event itself is fine
    console.error("Nie udało się wczytać bazy startowej pytań:", seedError);
  }
  return {
    status: "created",
    event: {
      id: data.id,
      name: data.name,
      organizerKey: data.organizer_key,
      tvKey: data.tv_key,
      restaurantKey: data.restaurant_key,
    },
  };
}
