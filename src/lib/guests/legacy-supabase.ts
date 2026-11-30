import type { DbClient } from "@/lib/supabase-client";
import type { GuestListDto } from "@/types";
import { toGuestList } from "./service";

// own-postgres (phase 2) — TEMPORARY. getGuestList over supabase-js for the services that still run on it and call it
// with their supabase client: seating (getSeatingBoard, publishSeating, saveDraft, restoreSnapshot) and orders
// (getOrderBoard, getRestaurantView). The same read as getGuestList had before the port and the same assembly
// (toGuestList). Each of those areas switches back to getGuestList from ./service when it is ported; the last one
// deletes this file (phase 2's grep for `.from(` / `.rpc(` in src/ finds it until then).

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
