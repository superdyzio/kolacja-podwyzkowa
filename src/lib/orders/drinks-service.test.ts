import { describe, expect, it, vi } from "vitest";
import type { PgClient } from "@/lib/postgres-client";
import { getDrinkItems } from "./drinks-service";

// A client whose every query fails with the given error (getDrinkItems: one tagged-template query).
function failingDb(error: { code: string; message: string }): PgClient {
  const query = () => Promise.reject(Object.assign(new Error(error.message), { code: error.code }));
  return query as unknown as PgClient;
}

describe("getDrinkItems (bill-drinks)", () => {
  it("answers no drinks while the table is missing (code deployed before its migration)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await getDrinkItems(failingDb({ code: "42P01", message: "missing" }), 1)).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it("throws on any other error", async () => {
    await expect(getDrinkItems(failingDb({ code: "57014", message: "timeout" }), 1)).rejects.toThrow(
      "Nie udało się odczytać napojów: timeout",
    );
  });
});
