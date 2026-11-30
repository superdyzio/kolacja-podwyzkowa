import postgres from "postgres";

// The one place that builds a postgres.js client and decides how values come back (own-postgres). Every value equals
// what Postgres's `to_json` — and so PostgREST — gives for it: ids and counts are numbers, a `date` is its
// "2026-11-11" text, a `timestamptz` is "2026-11-11T12:06:54.197263+00:00", never a `Date` object or a bigint string.
// tests/integration/pg-driver.test.ts checks every type in use against Postgres's own `to_json`.
//
// Pure (no `astro:*` and no `@/` imports, only erasable TypeScript), so the scripts can import it under
// `node --experimental-strip-types` and the tests can build the same client from process.env.

export type DbClient = postgres.Sql;

// ---- Converters (text from Postgres → the value `to_json` would give) ----------------------------------------------

// `date`: the text itself ("2026-11-11"), exactly what `to_json` gives.
export function parseDate(text: string): string {
  return text;
}

// `timestamptz` (DateStyle ISO): "2026-11-11 12:06:54.197263+00" → "2026-11-11T12:06:54.197263+00:00". Offsets with
// minutes or seconds ("+05:30", "+00:17:30") already have the `to_json` form; a whole-hour offset gets ":00", also
// before a " BC" suffix ("…+00 BC" → "…+00:00 BC"). "infinity" passes through, like in `to_json`.
export function parseTimestamptz(text: string): string {
  return text.replace(" ", "T").replace(/([+-]\d\d)( BC)?$/, "$1:00$2");
}

// `timestamp` (without time zone; no column uses it, but an expression like `at time zone` returns it).
export function parseTimestamp(text: string): string {
  return text.replace(" ", "T");
}

// `int8` (ids, counts, `sum` of integers): a number, never a string. Beyond 2^53 a number would silently lose digits,
// so such a value throws instead.
export function parseInt8(text: string): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`int8 value outside the safe integer range: ${text}`);
  }
  return value;
}

// `numeric` (`sum` of bigints): a number; NaN and ±Infinity throw.
export function parseNumeric(text: string): number {
  const value = Number(text);
  if (!Number.isFinite(value)) {
    throw new RangeError(`numeric value is not a finite number: ${text}`);
  }
  return value;
}

// `real` / `double precision`: a number; `to_json` gives "NaN", "Infinity" and "-Infinity" as strings, so do we.
export function parseFloatValue(text: string): number | string {
  const value = Number(text);
  return Number.isFinite(value) ? value : text;
}

// ---- Serialising (JS value → text for Postgres) --------------------------------------------------------------------

// Strings go as they are (no round trip through `Date`, which would drop microseconds); a `Date` as its ISO form.
export function serializeTimestamp(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function serializeBoolean(value: unknown): string {
  return value === true ? "t" : value === false ? "f" : String(value);
}

// ---- Arrays ----------------------------------------------------------------------------------------------------------
// postgres.js 3.x parses array text without NULL handling (a NULL element comes back as the string "NULL" or NaN),
// while `to_json` gives null. So every array type below gets its own parser and serializer, built on its element's
// converter. (postgres.js leaves an array type alone when both are set.)

function malformedArray(text: string): Error {
  return new Error(`Malformed array literal: ${text}`);
}

// Postgres array output → nested JS arrays: quoted elements may hold escaped quotes and backslashes, an unquoted NULL
// is null (a string "NULL" is always quoted), and a non-default lower bound ("[0:1]={1,2}") is dropped like
// `to_json` drops it.
export function parseArray(text: string, element: (text: string) => unknown): unknown[] {
  let pos = text.startsWith("[") ? text.indexOf("=") + 1 : 0;

  const level = (): unknown[] => {
    if (text[pos] !== "{") {
      throw malformedArray(text);
    }
    pos++;
    const items: unknown[] = [];
    if (text[pos] === "}") {
      pos++;
      return items;
    }
    for (;;) {
      if (text[pos] === "{") {
        items.push(level());
      } else if (text[pos] === '"') {
        pos++;
        let value = "";
        while (pos < text.length && text[pos] !== '"') {
          if (text[pos] === "\\") {
            pos++;
          }
          value += text.charAt(pos);
          pos++;
        }
        pos++;
        items.push(element(value));
      } else {
        const start = pos;
        while (pos < text.length && text[pos] !== "," && text[pos] !== "}") {
          pos++;
        }
        const raw = text.slice(start, pos);
        items.push(raw === "NULL" ? null : element(raw));
      }
      if (text[pos] === ",") {
        pos++;
      } else if (text[pos] === "}") {
        pos++;
        return items;
      } else {
        throw malformedArray(text);
      }
    }
  };

  const result = level();
  if (pos !== text.length) {
    throw malformedArray(text);
  }
  return result;
}

// JS array → Postgres array text, every element quoted and escaped; null → NULL; `undefined` throws like postgres.js
// does for a plain parameter. A non-array (an array literal already written as text) goes as it is.
export function serializeArray(value: unknown, element: (value: unknown) => string): string {
  if (!Array.isArray(value)) {
    return String(value);
  }
  const items = value.map((item: unknown) => {
    if (item === undefined) {
      throw Object.assign(new Error("Undefined values are not allowed"), { code: "UNDEFINED_VALUE" });
    }
    if (item === null) {
      return "NULL";
    }
    if (Array.isArray(item)) {
      return serializeArray(item, element);
    }
    return `"${element(item).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  });
  return `{${items.join(",")}}`;
}

// ---- Type table ------------------------------------------------------------------------------------------------------

interface ElementType {
  oid: number;
  // pg_type.typarray of the element type (checked against the database by the driver test).
  array: number;
  parse: (text: string) => unknown;
  serialize: (value: unknown) => string;
}

const identity = (text: string): string => text;

// Every element type whose arrays get our parser: the types in use and the ones with a converter of their own.
export const PG_ARRAY_ELEMENTS: Readonly<Record<string, ElementType>> = {
  bool: { oid: 16, array: 1000, parse: (text) => text === "t", serialize: serializeBoolean },
  int2: { oid: 21, array: 1005, parse: Number, serialize: String },
  int4: { oid: 23, array: 1007, parse: Number, serialize: String },
  int8: { oid: 20, array: 1016, parse: parseInt8, serialize: String },
  numeric: { oid: 1700, array: 1231, parse: parseNumeric, serialize: String },
  float4: { oid: 700, array: 1021, parse: parseFloatValue, serialize: String },
  float8: { oid: 701, array: 1022, parse: parseFloatValue, serialize: String },
  text: { oid: 25, array: 1009, parse: identity, serialize: String },
  varchar: { oid: 1043, array: 1015, parse: identity, serialize: String },
  date: { oid: 1082, array: 1182, parse: parseDate, serialize: serializeTimestamp },
  timestamp: { oid: 1114, array: 1115, parse: parseTimestamp, serialize: serializeTimestamp },
  timestamptz: { oid: 1184, array: 1185, parse: parseTimestamptz, serialize: serializeTimestamp },
  json: { oid: 114, array: 199, parse: JSON.parse, serialize: (value) => JSON.stringify(value) },
  jsonb: { oid: 3802, array: 3807, parse: JSON.parse, serialize: (value) => JSON.stringify(value) },
};

function buildTypes(): Record<string, postgres.PostgresType> {
  const types: Record<string, postgres.PostgresType> = {
    date: { to: 1082, from: [1082], parse: parseDate, serialize: serializeTimestamp },
    timestamp: { to: 1114, from: [1114], parse: parseTimestamp, serialize: serializeTimestamp },
    timestamptz: { to: 1184, from: [1184], parse: parseTimestamptz, serialize: serializeTimestamp },
    int8: { to: 20, from: [20], parse: parseInt8, serialize: String },
    numeric: { to: 1700, from: [1700], parse: parseNumeric, serialize: String },
    float: { to: 701, from: [700, 701], parse: parseFloatValue, serialize: String },
  };
  for (const [name, element] of Object.entries(PG_ARRAY_ELEMENTS)) {
    types[`${name}_array`] = {
      to: element.array,
      from: [element.array],
      parse: (text: string) => parseArray(text, element.parse),
      serialize: (value: unknown) => serializeArray(value, element.serialize),
    };
  }
  return types;
}

const PG_TYPES = buildTypes();

export interface PgClientOptions {
  // Pool size (default 10).
  max?: number;
}

// A pool (connections open lazily, on the first query). `undefined` as a value throws (postgres.js's default): leave
// an optional column out of the SQL instead. Errors are postgres.js's `PostgresError` (`code`, `message`, `detail`,
// `hint`). The session runs in UTC with ISO date output (pinned, because the date and timestamp converters parse the ISO
// text form); the converters are correct for any offset anyway.
export function createPgClient(url: string, options: PgClientOptions = {}): DbClient {
  return postgres(url, {
    max: options.max ?? 10,
    idle_timeout: 30,
    connect_timeout: 10,
    // A direct connection with no pooler in between, so prepared statements are safe.
    prepare: true,
    onnotice: () => undefined,
    connection: { TimeZone: "UTC", DateStyle: "ISO, MDY", application_name: "kolacja" },
    types: PG_TYPES,
  });
}
