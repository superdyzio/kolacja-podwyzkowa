import type { DbClient } from "@/lib/supabase-client";
import type { SeatingSnapshot } from "@/types";
import { toSeatingSnapshot, toSnapshotRooms } from "./service";

// own-postgres (phase 2) — TEMPORARY. getLatestSnapshot and getPlanVersion over supabase-js for the service that still
// runs on it and calls them with its supabase client: orders (getOrderBoard, getRestaurantView). The same reads as
// before the port, in the same explicit orders, and the same assembly (toSeatingSnapshot, toSnapshotRooms). Orders
// switch back to the readers of ./service when they are ported (area e), which deletes this file (phase 2's grep for
// `.from(` / `.rpc(` in src/ finds it until then).

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

export async function getLatestSnapshotOverSupabase(db: DbClient, eventId: number): Promise<SeatingSnapshot | null> {
  const { data: row, error } = await db
    .from("seating_snapshot")
    .select("id, published_at, chair_pitch, erased_seats")
    .eq("event_id", eventId)
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    fail("odczytać publikacji", error.message);
  }
  if (!row) {
    return null;
  }
  const [tables, seats, rooms] = await Promise.all([
    db
      .from("seating_snapshot_table")
      .select("id, table_id, room_name, name, seat_count, shape, pos_x, pos_y, rotation")
      .eq("snapshot_id", row.id)
      .order("id"),
    db
      .from("seating_snapshot_seat")
      .select("snapshot_table_id, seat, guest_id, guest_name")
      .eq("snapshot_id", row.id)
      .order("snapshot_table_id")
      .order("seat"),
    db
      .from("seating_snapshot_room")
      .select("room_name, outline_x, outline_y, outline_w, outline_h")
      .eq("snapshot_id", row.id)
      .order("id"),
  ]);
  if (tables.error) {
    fail("odczytać publikacji", tables.error.message);
  }
  if (seats.error) {
    fail("odczytać publikacji", seats.error.message);
  }
  if (rooms.error) {
    fail("odczytać publikacji", rooms.error.message);
  }
  return toSeatingSnapshot(row, tables.data, seats.data, toSnapshotRooms(rooms.data));
}

export async function getPlanVersionOverSupabase(db: DbClient, eventId: number): Promise<number | null> {
  const { data, error } = await db.from("venue_plan").select("updated_at").eq("event_id", eventId).maybeSingle();
  if (error) {
    fail("odczytać planu", error.message);
  }
  return data ? Date.parse(data.updated_at) : null;
}
