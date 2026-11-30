import type { DbClient } from "@/lib/supabase-client";
import type { KitchenRsvpRows } from "./rules";
import { toKitchenRsvp } from "./service";

// own-postgres (phase 2) — TEMPORARY. readKitchenRsvp over supabase-js for the service that still runs on it and
// calls it with its supabase client: orders (getRestaurantView). The same two reads as readKitchenRsvp had before the
// port and the same assembly (toKitchenRsvp). Orders switch back to readKitchenRsvp from ./service when they are
// ported (area e), which deletes this file (phase 2's grep for `.from(` / `.rpc(` in src/ finds it until then).

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

export async function readKitchenRsvpOverSupabase(db: DbClient, eventId: number): Promise<KitchenRsvpRows> {
  const [options, answers] = await Promise.all([
    db.from("event_rsvp_option").select("menu_item_id", { count: "exact", head: true }).eq("event_id", eventId),
    db.from("guest_rsvp").select("guest_id, answered_by, answered_at, menu_item(name, course)").eq("event_id", eventId),
  ]);
  if (options.error) {
    fail("odczytać dań do wyboru", options.error.message);
  }
  if (answers.error) {
    fail("odczytać odpowiedzi gości", answers.error.message);
  }
  return toKitchenRsvp(
    options.count ?? 0,
    answers.data.map((row) => ({
      guest_id: row.guest_id,
      answered_by: row.answered_by,
      answered_at: row.answered_at,
      dish_name: row.menu_item?.name ?? null,
      dish_course: row.menu_item?.course ?? null,
    })),
  );
}
