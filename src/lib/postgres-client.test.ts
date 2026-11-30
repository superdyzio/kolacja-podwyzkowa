import { describe, expect, it } from "vitest";
import {
  parseArray,
  parseDate,
  parseFloatValue,
  parseInt8,
  parseNumeric,
  parseTimestamp,
  parseTimestamptz,
  serializeArray,
  serializeTimestamp,
} from "./postgres-client";

// The expected values are what Postgres 17's `to_json` gives for the same text (checked against the database itself
// in tests/integration/pg-driver.test.ts).

describe("parseTimestamptz", () => {
  it.each([
    ["2026-11-11 12:06:54.197263+00", "2026-11-11T12:06:54.197263+00:00"],
    ["2026-11-11 12:06:54+00", "2026-11-11T12:06:54+00:00"],
    ["2026-11-11 12:06:54.5+00", "2026-11-11T12:06:54.5+00:00"],
    ["2026-11-11 08:06:54-04", "2026-11-11T08:06:54-04:00"],
    ["2026-11-11 17:36:54.197263+05:30", "2026-11-11T17:36:54.197263+05:30"],
    ["1890-01-01 12:17:30+00:17:30", "1890-01-01T12:17:30+00:17:30"],
    ["0044-03-15 12:00:00+00 BC", "0044-03-15T12:00:00+00:00 BC"],
    ["12345-01-01 00:00:00+00", "12345-01-01T00:00:00+00:00"],
    ["infinity", "infinity"],
    ["-infinity", "-infinity"],
  ])("%s → %s", (text, expected) => {
    expect(parseTimestamptz(text)).toBe(expected);
  });
});

describe("parseTimestamp and parseDate", () => {
  it("keeps a date's text and puts a T into a timestamp", () => {
    expect(parseDate("2026-11-11")).toBe("2026-11-11");
    expect(parseDate("0044-03-15 BC")).toBe("0044-03-15 BC");
    expect(parseTimestamp("2026-11-11 12:06:54.197263")).toBe("2026-11-11T12:06:54.197263");
  });
});

describe("parseInt8", () => {
  it.each([
    ["0", 0],
    ["-42", -42],
    ["9007199254740991", Number.MAX_SAFE_INTEGER],
    ["-9007199254740991", Number.MIN_SAFE_INTEGER],
  ])("%s → %d", (text, expected) => {
    expect(parseInt8(text)).toBe(expected);
  });

  it.each(["9007199254740992", "-9007199254740992", "9223372036854775807"])("throws for %s", (text) => {
    expect(() => parseInt8(text)).toThrow(RangeError);
  });
});

describe("parseNumeric", () => {
  it.each([
    ["0", 0],
    ["1.50", 1.5],
    ["-123456789012345.5", -123456789012345.5],
    ["0.000001", 0.000001],
  ])("%s → %d", (text, expected) => {
    expect(parseNumeric(text)).toBe(expected);
  });

  it.each(["NaN", "Infinity", "-Infinity"])("throws for %s", (text) => {
    expect(() => parseNumeric(text)).toThrow(RangeError);
  });
});

describe("parseFloatValue", () => {
  it("gives numbers, and NaN / ±Infinity as the strings to_json gives", () => {
    expect(parseFloatValue("1.5")).toBe(1.5);
    expect(parseFloatValue("1e+300")).toBe(1e300);
    expect(parseFloatValue("NaN")).toBe("NaN");
    expect(parseFloatValue("Infinity")).toBe("Infinity");
    expect(parseFloatValue("-Infinity")).toBe("-Infinity");
  });
});

describe("serializeTimestamp", () => {
  it("sends a Date as ISO and a string as it is", () => {
    expect(serializeTimestamp(new Date("2026-11-11T12:00:00.123Z"))).toBe("2026-11-11T12:00:00.123Z");
    expect(serializeTimestamp("2026-11-11T12:00:00.123456+00:00")).toBe("2026-11-11T12:00:00.123456+00:00");
    expect(serializeTimestamp("2026-11-11")).toBe("2026-11-11");
  });
});

describe("parseArray", () => {
  it("handles NULL, quoting, escapes, empty and nested arrays and lower bounds", () => {
    expect(parseArray('{a,NULL,"NULL","","x,y","q\\"z","b\\\\c","{br}"," sp "}', (text) => text)).toEqual([
      "a",
      null,
      "NULL",
      "",
      "x,y",
      'q"z',
      "b\\c",
      "{br}",
      " sp ",
    ]);
    expect(parseArray("{}", Number)).toEqual([]);
    expect(parseArray("{{1,2},{3,NULL}}", Number)).toEqual([
      [1, 2],
      [3, null],
    ]);
    expect(parseArray("[0:1]={1,2}", Number)).toEqual([1, 2]);
    expect(parseArray("{1,NULL}", parseInt8)).toEqual([1, null]);
  });

  it("applies the element converter to every non-null element", () => {
    expect(parseArray('{"2026-01-01 10:00:00.5+00",NULL}', parseTimestamptz)).toEqual([
      "2026-01-01T10:00:00.5+00:00",
      null,
    ]);
    expect(parseArray('{"{\\"a\\": 1}",NULL,1,"\\"s\\"","null"}', JSON.parse)).toEqual([{ a: 1 }, null, 1, "s", null]);
  });

  it.each(["", "1,2", "{1,2", '{"a}', "{1,2}x"])("throws for the malformed %j", (text) => {
    expect(() => parseArray(text, (value) => value)).toThrow(/Malformed array literal/);
  });
});

describe("serializeArray", () => {
  it("quotes and escapes every element, null as NULL, nested arrays as nested literals", () => {
    expect(serializeArray(["a", null, "NULL", 'q"z', "b\\c", ""], String)).toBe(
      '{"a",NULL,"NULL","q\\"z","b\\\\c",""}',
    );
    expect(serializeArray([], String)).toBe("{}");
    expect(
      serializeArray(
        [
          [1, 2],
          [3, null],
        ],
        String,
      ),
    ).toBe('{{"1","2"},{"3",NULL}}');
  });

  it("round-trips through parseArray", () => {
    const values = ["a", null, "NULL", "", "x,y", 'q"z', "b\\c", "{br}", " sp "];
    expect(parseArray(serializeArray(values, String), (text) => text)).toEqual(values);
  });

  it("throws for an undefined element and passes a non-array through", () => {
    expect(() => serializeArray([1, undefined], String)).toThrow(/Undefined values are not allowed/);
    expect(serializeArray("{1,2}", String)).toBe("{1,2}");
  });
});
