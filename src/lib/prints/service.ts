import { getEventBranding } from "@/lib/branding/service";
import { dietBoard } from "@/lib/diets/board";
import { getGuestList } from "@/lib/guests/service";
import type { PgClient } from "@/lib/postgres-client";
import { isUpToDate, toPublishedSeating } from "@/lib/seating/published";
import { getAssignments, getLatestSnapshot } from "@/lib/seating/service";
import { errorMessage, maybeOne } from "@/lib/sql";
import type { DbClient } from "@/lib/supabase-client";
import { getVenue } from "@/lib/venue/service";
import type { RoomPrintSourceDto } from "@/types";

// What a room print reads (room-prints, S-24; FR-038) — ONE loader for every print page (client, panel, floors),
// called after the page's guard opened the event: its name, date and whether the guests' data was deleted (S-26), the
// brand, the latest PUBLISHED seating (id-free), whether the working arrangement still matches it (the same reads as
// the seating board) and — only with `diets` (the staff list) — the diets at the published seats (S-23's diet board).
// Null for an unknown id or a venue template.
//
// own-postgres (phases 2–3): `pg` for the event row, the brand and the venue (ported); `db` (supabase-js) only for the
// guest list, the working arrangement and the latest snapshot (guests, seating), until those areas are ported.

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

export async function getRoomPrintSource(
  db: DbClient,
  pg: PgClient,
  eventId: number,
  { diets }: { diets: boolean },
): Promise<RoomPrintSourceDto | null> {
  const [eventRow, branding, guestList, venue, assignments, latest] = await Promise.all([
    pg<{ name: string; event_date: string; guest_data_purged_at: string | null }[]>`
      select name, event_date, guest_data_purged_at from public.event where id = ${eventId} and is_template = false
    `
      .then(maybeOne)
      .catch((error: unknown) => fail("odczytać wydarzenia do wydruku", errorMessage(error))),
    getEventBranding(pg, eventId),
    getGuestList(db, eventId),
    getVenue(pg, eventId),
    getAssignments(db, eventId),
    getLatestSnapshot(db, eventId),
  ]);
  if (!eventRow) {
    return null;
  }
  return {
    event: {
      name: eventRow.name,
      date: eventRow.event_date,
      purgedAt: eventRow.guest_data_purged_at,
    },
    branding,
    published: toPublishedSeating(latest),
    upToDate: isUpToDate(latest, { guestList, venue, assignments }),
    diets: diets ? dietBoard(latest, guestList.guests) : null,
  };
}
