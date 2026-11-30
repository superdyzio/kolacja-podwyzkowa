import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addDrinkItem,
  deleteDrinkItem,
  drinkTotals,
  getDrinkItems,
  getOrderBoard,
  getRestaurantView,
  MAX_DRINK_ITEMS,
  updateDrinkItem,
} from "@/lib/orders";
import type { DbClient } from "@/lib/postgres-client";
import { errorMessage, one, sqlState } from "@/lib/sql";
import type { DrinkItemDto } from "@/types";
import {
  createTestEvent,
  hasLocalDb,
  hasSupabaseRest,
  localDb,
  releaseTestEvent,
  supabaseRestEnv,
  testTag,
  type TestEvent,
} from "./helpers";

// The drinks on the bill (bill-drinks) against the local DB. The suite works only on the drinks it creates (names end
// with its tag) and deletes them again.
describe.skipIf(!hasLocalDb)("drinks on the bill", () => {
  let db: DbClient;
  let event: TestEvent;
  let restUrl: string;
  const tag = testTag();

  // The SQLSTATE an insert fails with, null when it succeeds (an error without one gives its text instead).
  const insertCode = (row: Record<string, string | number>) =>
    db`insert into public.drink_item ${db(row)}`.then(
      () => null,
      (error: unknown) => sqlState(error) ?? errorMessage(error),
    );

  function mine(drinks: readonly DrinkItemDto[]): DrinkItemDto[] {
    return drinks.filter((drink) => drink.name.endsWith(tag));
  }

  beforeAll(async () => {
    db = localDb();
    event = await createTestEvent(db);
    // Supabase's REST API, only for the browser-role probes (they skip without it; removed in phase 4 with Supabase).
    const rest = supabaseRestEnv();
    restUrl = rest ? `${rest.url}/rest/v1` : "";
  });

  afterAll(async () => {
    await db`delete from public.drink_item where name like ${`%${tag}`}`;
    await releaseTestEvent(db, event);
  });

  it("adds, changes and deletes drinks; the board carries them and their sum", async () => {
    expect(
      await addDrinkItem(localDb(), event.id, { name: `Piwo ${tag}`, quantity: 12, unitPriceGrosze: 1_400 }),
    ).toEqual({
      status: "added",
    });
    expect(
      await addDrinkItem(localDb(), event.id, { name: `Wino ${tag}`, quantity: 2, unitPriceGrosze: 12_900 }),
    ).toEqual({
      status: "added",
    });
    const board = await getOrderBoard(localDb(), event.id);
    const [piwo, wino] = mine(board.drinks);
    expect(piwo).toMatchObject({ name: `Piwo ${tag}`, quantity: 12, unitPriceGrosze: 1_400 });
    expect(wino).toMatchObject({ name: `Wino ${tag}`, quantity: 2, unitPriceGrosze: 12_900 });
    expect(board.drinkTotals).toEqual(drinkTotals(board.drinks));
    expect(drinkTotals([piwo, wino])).toEqual({ lines: 2, quantity: 14, totalGrosze: 12 * 1_400 + 2 * 12_900 });
    // The dishes' totals stay the dishes' own.
    expect(board.totals.totalGrosze).toBe(board.items.reduce((sum, i) => sum + i.quantity * i.unitPriceGrosze, 0));

    expect(await updateDrinkItem(localDb(), event.id, piwo.id, { quantity: 15, unitPriceGrosze: 1_500 })).toEqual({
      status: "updated",
    });
    expect(await updateDrinkItem(localDb(), event.id, wino.id, { name: `Wino czerwone ${tag}` })).toEqual({
      status: "updated",
    });
    const changed = mine(await getDrinkItems(localDb(), event.id));
    expect(changed).toEqual([
      { id: piwo.id, name: `Piwo ${tag}`, quantity: 15, unitPriceGrosze: 1_500 },
      { id: wino.id, name: `Wino czerwone ${tag}`, quantity: 2, unitPriceGrosze: 12_900 },
    ]);

    expect(await deleteDrinkItem(localDb(), event.id, wino.id)).toEqual({ status: "deleted" });
    expect(await deleteDrinkItem(localDb(), event.id, wino.id)).toEqual({ status: "not-found" });
    expect(await updateDrinkItem(localDb(), event.id, wino.id, { quantity: 1 })).toEqual({ status: "not-found" });
    expect(mine(await getDrinkItems(localDb(), event.id)).map((drink) => drink.id)).toEqual([piwo.id]);
  });

  it("never reaches the restaurant's view", async () => {
    expect(
      await addDrinkItem(localDb(), event.id, { name: `Wódka ${tag}`, quantity: 1, unitPriceGrosze: 9_900 }),
    ).toEqual({
      status: "added",
    });
    const view = JSON.stringify(await getRestaurantView(localDb(), event.id));
    expect(view).not.toContain(tag);
    expect(view).not.toContain("drink");
  });

  it("stops at the line limit", async () => {
    const { count } = one(
      await db<{ count: number }[]>`select count(*) as count from public.drink_item where event_id = ${event.id}`,
    );
    const missing = MAX_DRINK_ITEMS - count;
    if (missing > 0) {
      const rows = Array.from({ length: missing }, (_, index) => ({
        event_id: event.id,
        name: `Woda ${String(index)} ${tag}`,
        quantity: 1,
        unit_price_grosze: 500,
      }));
      await db`insert into public.drink_item ${db(rows, "event_id", "name", "quantity", "unit_price_grosze")}`;
    }
    expect(await addDrinkItem(localDb(), event.id, { name: `Sok ${tag}`, quantity: 1, unitPriceGrosze: 900 })).toEqual({
      status: "too-many",
    });
    await db`delete from public.drink_item where name like ${`Woda % ${tag}`}`;
  });

  it("keeps the DB bounds", async () => {
    for (const row of [
      { name: "", quantity: 1, unit_price_grosze: 100 },
      { name: `Piwo ${tag}`, quantity: 0, unit_price_grosze: 100 },
      { name: `Piwo ${tag}`, quantity: 1_000, unit_price_grosze: 100 },
      { name: `Piwo ${tag}`, quantity: 1, unit_price_grosze: -1 },
      { name: `Piwo ${tag}`, quantity: 1, unit_price_grosze: 10_000_001 },
    ]) {
      expect(await insertCode({ ...row, event_id: event.id })).toBe("23514");
    }
    expect(
      await insertCode({ event_id: event.id, name: `Piwo ${tag}`, quantity: 999, unit_price_grosze: 0 }),
    ).toBeNull();
  });

  it.skipIf(!hasSupabaseRest)("gives browser roles nothing", async () => {
    for (const headers of [{}, { apikey: "anything" }] as Record<string, string>[]) {
      const rows = await fetch(`${restUrl}/drink_item?select=*`, { headers });
      if (rows.ok) {
        expect(await rows.json()).toEqual([]);
      }
      const insert = await fetch(`${restUrl}/drink_item`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Wstrzyknięte", quantity: 1, unit_price_grosze: 100 }),
      });
      expect(insert.ok).toBe(false);
    }
  });
});
