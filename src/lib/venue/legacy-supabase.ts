import type { DbClient } from "@/lib/supabase-client";
import type { VenueDto } from "@/types";
import { toVenueDto } from "./service";

// own-postgres (phase 2) — TEMPORARY. getVenue over supabase-js for the services that still run on it and call it with
// their supabase client: seating (getSeatingBoard, publishSeating, saveDraft, restoreSnapshot), orders (getOrderBoard,
// getRestaurantView) and the privacy export (getEventExport). The same three reads as getVenue had before the port and
// the same assembly (toVenueDto). Each of those areas switches back to getVenue from ./service when it is ported; the
// last one deletes this file (phase 2's grep for `.from(` / `.rpc(` in src/ finds it until then).

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

export async function getVenueOverSupabase(db: DbClient, eventId: number): Promise<VenueDto> {
  const [plan, rooms, tables] = await Promise.all([
    db.from("venue_plan").select("mime_type, byte_size, updated_at, chair_pitch").eq("event_id", eventId).maybeSingle(),
    db
      .from("venue_room")
      .select("id, name, outline_x, outline_y, outline_w, outline_h")
      .eq("event_id", eventId)
      .order("id"),
    db
      .from("venue_table")
      .select("id, room_id, name, seat_count, shape, pos_x, pos_y, rotation")
      .eq("event_id", eventId),
  ]);
  if (plan.error) {
    fail("odczytać planu", plan.error.message);
  }
  if (rooms.error) {
    fail("odczytać sal", rooms.error.message);
  }
  if (tables.error) {
    fail("odczytać stolików", tables.error.message);
  }
  return toVenueDto(plan.data, rooms.data, tables.data);
}
