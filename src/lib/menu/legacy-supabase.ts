import type { DbClient } from "@/lib/supabase-client";
import type { MenuItemDto } from "@/types";
import { availableItems, isEventMenuMode } from "./rules";
import { toCatalogItems } from "./service";

// own-postgres (phase 2) — TEMPORARY. getAvailableMenu over supabase-js for the service that still runs on it and
// calls it with its supabase client: orders (getOrderBoard). The same reads as getAvailableMenu had before the port
// (the event's mode, the catalog, the reduced menu's items) and the same assembly (toCatalogItems, availableItems).
// Orders switch back to getAvailableMenu from ./service when they are ported (area e), which deletes this file (phase
// 2's grep for `.from(` / `.rpc(` in src/ finds it until then).

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

export async function getAvailableMenuOverSupabase(db: DbClient, eventId: number): Promise<MenuItemDto[]> {
  const { data: event, error } = await db
    .from("event")
    .select("restaurant_id, menu_mode")
    .eq("id", eventId)
    .eq("is_template", false)
    .maybeSingle();
  if (error) {
    fail("odczytać menu wydarzenia", error.message);
  }
  if (!event) {
    return [];
  }
  const mode = isEventMenuMode(event.menu_mode) ? event.menu_mode : "off";
  if (mode === "off") {
    return [];
  }
  const [catalog, chosen] = await Promise.all([
    db.from("menu_item").select("id, name, course, price_grosze").eq("restaurant_id", event.restaurant_id),
    mode === "reduced"
      ? db.from("event_menu_item").select("menu_item_id").eq("event_id", eventId)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (catalog.error) {
    fail("odczytać menu lokalu", catalog.error.message);
  }
  if (chosen.error) {
    fail("odczytać menu wydarzenia", chosen.error.message);
  }
  return availableItems(mode, toCatalogItems(catalog.data), new Set(chosen.data.map((row) => row.menu_item_id)));
}
