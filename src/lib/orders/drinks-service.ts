import type { DbClient } from "@/lib/postgres-client";
import { errorMessage, one, sqlState } from "@/lib/sql";
import type { DrinkItemDto } from "@/types";
import { MAX_DRINK_ITEMS } from "./drinks";

// The drinks on the restaurant's bill (bill-drinks) of one event (every read and write limited to `eventId`): the
// organizer's own list for checking the bill. Only the organizer's order board reads it — never the guest, TV or restaurant paths. DB errors always
// throw; expected outcomes come back as status unions. Inputs are already normalized and validated (drinks.ts).

// Postgres' "no such table". Only while the code runs before its migration (deploy order mistake on the evening): the
// order page and „Wydane” keep working with an empty drinks list; adding one still fails.
const MISSING_TABLE_CODES = new Set(["42P01"]);

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

interface DrinkRow {
  id: number;
  name: string;
  quantity: number;
  unit_price_grosze: number;
}

function toDrinkDto(row: DrinkRow): DrinkItemDto {
  return { id: row.id, name: row.name, quantity: row.quantity, unitPriceGrosze: row.unit_price_grosze };
}

// In the order they were entered.
export async function getDrinkItems(db: DbClient, eventId: number): Promise<DrinkItemDto[]> {
  const data = await db<DrinkRow[]>`
    select id, name, quantity, unit_price_grosze from public.drink_item where event_id = ${eventId} order by id
  `.catch((error: unknown) => {
    const code = sqlState(error);
    if (code !== null && MISSING_TABLE_CODES.has(code)) {
      // eslint-disable-next-line no-console -- the only trace of the deploy-order mistake (Lambda logs)
      console.error(`drink_item is missing (${code}): run the migration 20261108120000_bill_drinks.sql`);
      return [];
    }
    fail("odczytać napojów", errorMessage(error));
  });
  return data.map(toDrinkDto);
}

export interface DrinkInput {
  name: string;
  quantity: number;
  unitPriceGrosze: number;
}

export type DrinkPatch = Partial<DrinkInput>;

export type AddDrinkResult = { status: "added" } | { status: "too-many" };

export async function addDrinkItem(db: DbClient, eventId: number, input: DrinkInput): Promise<AddDrinkResult> {
  const counted = await db<{ count: number }[]>`
    select count(*) as count from public.drink_item where event_id = ${eventId}
  `
    .then(one)
    .catch((error: unknown) => fail("dodać napoju", errorMessage(error)));
  if (counted.count >= MAX_DRINK_ITEMS) {
    return { status: "too-many" };
  }
  await db`
    insert into public.drink_item (event_id, name, quantity, unit_price_grosze)
      values (${eventId}, ${input.name}, ${input.quantity}, ${input.unitPriceGrosze})
  `.catch((error: unknown) => fail("dodać napoju", errorMessage(error)));
  return { status: "added" };
}

export type UpdateDrinkResult = { status: "updated" } | { status: "not-found" };

export async function updateDrinkItem(
  db: DbClient,
  eventId: number,
  id: number,
  patch: DrinkPatch,
): Promise<UpdateDrinkResult> {
  const update = {
    ...(patch.name === undefined ? {} : { name: patch.name }),
    ...(patch.quantity === undefined ? {} : { quantity: patch.quantity }),
    ...(patch.unitPriceGrosze === undefined ? {} : { unit_price_grosze: patch.unitPriceGrosze }),
    updated_at: new Date().toISOString(),
  };
  const data = await db<{ id: number }[]>`
    update public.drink_item set ${db(update)} where id = ${id} and event_id = ${eventId} returning id
  `.catch((error: unknown) => fail("zmienić napoju", errorMessage(error)));
  return data.length > 0 ? { status: "updated" } : { status: "not-found" };
}

export type DeleteDrinkResult = { status: "deleted" } | { status: "not-found" };

export async function deleteDrinkItem(db: DbClient, eventId: number, id: number): Promise<DeleteDrinkResult> {
  const data = await db<{ id: number }[]>`
    delete from public.drink_item where id = ${id} and event_id = ${eventId} returning id
  `.catch((error: unknown) => fail("usunąć napoju", errorMessage(error)));
  return data.length > 0 ? { status: "deleted" } : { status: "not-found" };
}
