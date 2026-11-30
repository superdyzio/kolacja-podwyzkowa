import { describe, expect, it } from "vitest";
import { assertIdentifier, errorMessage, json, JsonArg, maybeOne, one, sqlState } from "./sql";

describe("assertIdentifier", () => {
  it.each(["expired_guest_data_events", "p_event_id", "_x", "a1"])("accepts %j", (name) => {
    expect(assertIdentifier(name)).toBe(name);
  });

  it.each(["", "1abc", "Event", "p-id", "a b", 'a"b', "public.fn", "fn()", "x;drop table event", "ą"])(
    "rejects %j",
    (name) => {
      expect(() => assertIdentifier(name)).toThrow(TypeError);
    },
  );
});

describe("one", () => {
  it("returns the only row", () => {
    expect(one([{ id: 1 }])).toEqual({ id: 1 });
  });

  it.each([[[]], [[{ id: 1 }, { id: 2 }]]])("throws for %j", (rows) => {
    expect(() => one(rows)).toThrow(/Expected exactly 1 row/);
  });
});

describe("maybeOne", () => {
  it("returns null for no row and the row for one", () => {
    expect(maybeOne([])).toBeNull();
    expect(maybeOne([{ id: 1 }])).toEqual({ id: 1 });
  });

  it("throws for two rows", () => {
    expect(() => maybeOne([{ id: 1 }, { id: 2 }])).toThrow(/Expected at most 1 row/);
  });
});

describe("json", () => {
  it("wraps the value and refuses to be serialised by itself", () => {
    const arg = json([{ guest_id: 1 }]);
    expect(arg).toBeInstanceOf(JsonArg);
    expect(arg.value).toEqual([{ guest_id: 1 }]);
    expect(() => JSON.stringify(arg)).toThrow(TypeError);
    expect(() => String(arg)).toThrow(TypeError);
  });
});

describe("errorMessage and sqlState", () => {
  it("reads the message of an error, a { message } object or anything else", () => {
    expect(errorMessage(Object.assign(new Error("ACCOUNT_NOT_FOUND"), { code: "P0001" }))).toBe("ACCOUNT_NOT_FOUND");
    expect(errorMessage({ message: "brak odpowiedzi" })).toBe("brak odpowiedzi");
    expect(errorMessage("tekst")).toBe("tekst");
  });

  it("gives a SQLSTATE only, never a connection error's code", () => {
    expect(sqlState(Object.assign(new Error("duplicate"), { code: "23505" }))).toBe("23505");
    expect(sqlState(Object.assign(new Error("raise"), { code: "P0001" }))).toBe("P0001");
    expect(sqlState(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))).toBeNull();
    expect(sqlState(new Error("plain"))).toBeNull();
    expect(sqlState(null)).toBeNull();
  });
});
