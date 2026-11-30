import type { OrganizerAccess } from "@/lib/access";
import { modulesOf } from "@/lib/access/resolve";
import type { DbClient } from "@/lib/postgres-client";
import { errorMessage, maybeOne } from "@/lib/sql";

interface ClientEventRow {
  id: number;
  name: string;
  organizer_key: string;
  tv_key: string;
  restaurant_key: string;
  venue_leads: boolean;
  modules_available: string[];
  modules_enabled: string[];
  modules_unlocked: string[];
}

// The organizer access of an event the panel guard has already opened (client-restaurant-split, S-14): what the
// organizer routes get from the middleware for /api/o/<key>/…, built here from the event row so the dispatcher can run
// them for staff. Filtered by BOTH ids (an event of another restaurant is unknown); null when there is none.
// venue-templates (S-15): `template` = true builds it for a venue template (the template dispatcher), false (default)
// only for a real event — a template id through the event dispatcher is unknown.
export async function getClientAccess(
  db: DbClient,
  restaurantId: number,
  eventId: number,
  template = false,
): Promise<OrganizerAccess | null> {
  const data = await db<ClientEventRow[]>`
    select id, name, organizer_key, tv_key, restaurant_key, venue_leads, modules_available, modules_enabled,
           modules_unlocked
      from public.event
      where id = ${eventId}
        and restaurant_id = ${restaurantId}
        and is_template = ${template}
  `
    .then(maybeOne)
    .catch((error: unknown) => {
      throw new Error(`Nie udało się odczytać wydarzenia klienta: ${errorMessage(error)}`);
    });
  if (!data) {
    return null;
  }
  return {
    role: "organizer",
    event: {
      id: data.id,
      name: data.name,
      organizerKey: data.organizer_key,
      tvKey: data.tv_key,
      restaurantKey: data.restaurant_key,
      venueLeads: data.venue_leads,
      modules: modulesOf(data),
    },
  };
}
