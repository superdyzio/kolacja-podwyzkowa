import type { DbClient } from "@/lib/supabase-client";
import type { GuestListDto } from "@/types";
import { toGuestList } from "./service";

// own-postgres (phase 2) — TEMPORARY. getGuestList over supabase-js for the service that still runs on it and calls it
// with its supabase client: orders (getOrderBoard, getRestaurantView; seating switched back with area d). The same
// read as getGuestList had before the port and the same assembly (toGuestList). Orders switch back to getGuestList
// from ./service when they are ported (area e), which deletes this file (phase 2's grep for `.from(` / `.rpc(` in src/
// finds it until then).

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

export async function getGuestListOverSupabase(db: DbClient, eventId: number): Promise<GuestListDto> {
  const { data, error } = await db
    .from("guest")
    .select("id, display_name, is_absent, group_id, diets, diet_note")
    .eq("event_id", eventId);
  if (error) {
    fail("odczytać listy gości", error.message);
  }
  return toGuestList(data);
}
