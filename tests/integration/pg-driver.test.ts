import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { updateEvent } from "@/lib/events";
import { addGuests, createGroup } from "@/lib/guests";
import { addOrderItem } from "@/lib/orders";
import { createPgClient, PG_ARRAY_ELEMENTS, type DbClient } from "@/lib/postgres-client";
import { updateRsvpSettings } from "@/lib/rsvp/service";
import { json, maybeOne, one, rpcValue, rpcVoid } from "@/lib/sql";
import {
  createTestEvent,
  createTestSeating,
  hasLocalDb,
  localDb,
  releaseTestEvent,
  testTag,
  type TestEvent,
  type TestSeating,
} from "./helpers";
import { localDbUrl } from "./local-pg";

// own-postgres: the postgres.js client (src/lib/postgres-client.ts) gives every value exactly as Postgres's `to_json`
// — and so PostgREST — gives it, and the helpers of src/lib/sql.ts behave like the supabase-js calls they replace.
// Works only on its own restaurant and event (and the rows it adds to them) and deletes them afterwards.

interface ProbeRow {
  v: unknown;
  j: string | null;
}

function fromJson(text: string | null): unknown {
  return text === null ? null : JSON.parse(text);
}

// SQL expressions, one per probe, for every column type in use (and the ones with a converter of their own).
const TO_JSON_CASES: readonly (readonly [string, string])[] = [
  ["bigint", "9007199254740991::bigint"],
  ["bigint", "(-42)::bigint"],
  ["bigint[]", "array[1, null, 9007199254740991]::bigint[]"],
  ["bigint[]", "'{}'::bigint[]"],
  ["boolean", "true"],
  ["boolean", "false"],
  ["boolean[]", "array[true, false, null]"],
  ["date", "'2026-11-11'::date"],
  ["date", "'0044-03-15 BC'::date"],
  ["date", "'infinity'::date"],
  ["date[]", "array['2026-11-11'::date, null]"],
  ["double precision", "1.5::float8"],
  ["double precision", "0.1::float8"],
  ["double precision", "1e300::float8"],
  ["double precision", "(-0.000001)::float8"],
  ["double precision", "'NaN'::float8"],
  ["double precision", "'Infinity'::float8"],
  ["double precision", "'-Infinity'::float8"],
  ["double precision[]", "array[0.5, null, 'NaN']::float8[]"],
  ["real", "1.25::real"],
  ["integer", "2147483647"],
  ["integer", "(-1)::integer"],
  ["integer[]", "array[[1, 2], [3, null]]::integer[]"],
  ["integer[]", "'[0:1]={1,2}'::integer[]"],
  ["integer[]", "'{}'::integer[]"],
  ["jsonb", `'{"a": [1, "x", null, true], "b": {"c": 1.5}}'::jsonb`],
  ["jsonb", "'[1, 2]'::jsonb"],
  ["jsonb", `'"s"'::jsonb`],
  ["jsonb", "'null'::jsonb"],
  ["jsonb[]", `array['{"a": 1}'::jsonb, null, '"s"', 'null', '1']`],
  ["json", `'{"a": [1, {"b": null}]}'::json`],
  ["smallint", "32767::smallint"],
  ["smallint[]", "array[1, null]::smallint[]"],
  ["text", `'zażółć "gęślą" \\ jaźń, {x}'::text`],
  ["text[]", `array['a', null, 'NULL', 'null', '', 'x,y', 'q"z', 'b\\c', '{br}', ' sp ', 'zażółć']::text[]`],
  ["text[]", "array[array['a', null], array['NULL', '']]::text[]"],
  ["varchar[]", "array['a', null]::varchar[]"],
  ["timestamptz", "'2026-11-11 12:06:54.197263+00'::timestamptz"],
  ["timestamptz", "'2026-11-11 12:06:54+00'::timestamptz"],
  ["timestamptz", "'2026-11-11 12:06:54.5+00'::timestamptz"],
  ["timestamptz", "now()"],
  ["timestamptz", "'infinity'::timestamptz"],
  ["timestamptz", "'0044-03-15 12:00:00+00 BC'::timestamptz"],
  ["timestamptz[]", "array['2026-01-01 10:00:00.5+00'::timestamptz, null]"],
  ["timestamp", "'2026-11-11 12:06:54.197263'::timestamp"],
  ["timestamp", "(now() at time zone 'Europe/Warsaw')"],
  ["numeric", "1.50::numeric"],
  ["numeric", "(-12345678901234567890)::numeric"],
  ["numeric", "0.000001::numeric"],
  ["numeric[]", "array[1.50, null]::numeric[]"],
  ["null", "null::bigint"],
  ["null", "null::text"],
  ["null", "null::date"],
  ["null", "null::timestamptz"],
  ["null", "null::jsonb"],
  ["null", "null::integer[]"],
];

// Non-zero offsets need a session time zone other than UTC (the app's sessions always run in UTC).
const OFFSET_CASES: readonly (readonly [string, string])[] = [
  ["Asia/Kolkata", "'2026-11-11 12:06:54.197263+00'::timestamptz"],
  ["America/Caracas", "'2026-11-11 12:06:54+00'::timestamptz"],
  ["Pacific/Chatham", "'2026-11-11 12:06:54.5+00'::timestamptz"],
  ["Europe/Amsterdam", "'1890-01-01 12:00:00+00'::timestamptz"],
  ["America/Caracas", "array['2026-11-11 12:06:54+00'::timestamptz, null]"],
];

describe.skipIf(!hasLocalDb)("postgres.js driver (own-postgres)", () => {
  let db: DbClient;
  let event: TestEvent;
  let seating: TestSeating;
  const tag = testTag();
  let guestIds: number[] = [];

  beforeAll(async () => {
    db = localDb();
    event = await createTestEvent(db, "pg-driver");

    // Rows with non-null dates, timestamps (with and without fractions), bigints and arrays, through the services.
    const added = await addGuests(localDb(), event.id, [
      { name: `Ala ${tag}`, diets: ["vegetarian", "nut-allergy"], dietNote: "bez orzechów" },
      { name: `Ola ${tag}` },
      { name: `Ela ${tag}`, diets: ["vegan"] },
    ]);
    if (added.status !== "added") {
      throw new Error(`Nie udało się dodać gości: ${added.status}`);
    }
    guestIds = added.added.map((guest) => guest.id);
    const group = await createGroup(localDb(), event.id, guestIds.slice(0, 2));
    if (group.status !== "created") {
      throw new Error(`Nie udało się utworzyć grupy: ${group.status}`);
    }
    for (const [index, guestId] of guestIds.entries()) {
      const result = await addOrderItem(localDb(), event.id, {
        name: `Danie ${index + 1} ${tag}`,
        note: index === 0 ? "bez cebuli" : null,
        quantity: index + 2,
        unitPriceGrosze: 1299 + index,
        assignment: { guestId },
      });
      if (result.status !== "added") {
        throw new Error(`Nie udało się dodać zamówienia: ${result.status}`);
      }
    }
    await updateEvent(localDb(), event.restaurantId, event.id, { archived: true, expectedGuests: 3 });
    await updateRsvpSettings(localDb(), event.id, { deadline: "2026-12-24T18:30:00.000Z" }, new Date());
    seating = await createTestSeating(db, event.id, tag, [{ seatCount: 4, shape: "round" }], 2);
  });

  afterAll(async () => {
    await releaseTestEvent(db, event);
  });

  describe("values equal to_json", () => {
    it.each(TO_JSON_CASES)("%s: %s", async (_type, expr) => {
      const row = one(await db.unsafe<ProbeRow[]>(`select ${expr} as v, to_json(${expr})::text as j`));
      expect(row.v).toStrictEqual(fromJson(row.j));
    });

    it.each(OFFSET_CASES)("timestamptz in %s: %s", async (timeZone, expr) => {
      const row = await db.begin(async (tx) => {
        await tx`select set_config('TimeZone', ${timeZone}, true)`;
        return one(await tx.unsafe<ProbeRow[]>(`select ${expr} as v, to_json(${expr})::text as j`));
      });
      expect(row.j).not.toContain("+00:00");
      expect(row.v).toStrictEqual(fromJson(row.j));
    });

    it("runs the session in UTC as application kolacja", async () => {
      const row = one(
        await db<{ tz: string; app: string }[]>`
          select current_setting('TimeZone') as tz, current_setting('application_name') as app`,
      );
      expect(row).toEqual({ tz: "UTC", app: "kolacja" });
      expect(db.options.max).toBe(10);
    });

    it("registers its array parsers under the database's own array type ids", async () => {
      const elements = Object.values(PG_ARRAY_ELEMENTS);
      const rows = await db<{ oid: number; typarray: number }[]>`
        select oid::integer as oid, typarray::integer as typarray from pg_type
        where oid = any(${elements.map((element) => element.oid)})`;
      expect(new Map(rows.map((row) => [row.oid, row.typarray]))).toEqual(
        new Map(elements.map((element) => [element.oid, element.array])),
      );
    });

    it("gives count(*), sum(bigint) (numeric) and sum(integer) (bigint) as numbers", async () => {
      const row = one(
        await db<{ n: unknown; id_sum: unknown; qty_sum: unknown }[]>`
          select count(*) as n, sum(guest_id) as id_sum, sum(quantity) as qty_sum
          from order_item where event_id = ${event.id}`,
      );
      expect(row).toStrictEqual({
        n: 3,
        id_sum: guestIds.reduce((sum, id) => sum + id, 0),
        qty_sum: 2 + 3 + 4,
      });
    });

    it("rejects an int8 beyond 2^53 and keeps the connection usable", async () => {
      const url = localDbUrl();
      if (!url) {
        throw new Error("DATABASE_URL is not local");
      }
      const single = createPgClient(url, { max: 1 });
      try {
        await expect(single`select 9007199254740993::bigint as v`).rejects.toThrow(RangeError);
        await expect(single`select x::bigint * 9007199254740991 as v from generate_series(1, 3) x`).rejects.toThrow(
          RangeError,
        );
        await expect(single`select 'NaN'::numeric as v`).rejects.toThrow(RangeError);
        expect([...(await single`select 1::bigint as v`)]).toStrictEqual([{ v: 1 }]);
      } finally {
        await single.end();
      }
    });
  });

  describe("write side", () => {
    it("throws on an undefined value", async () => {
      await expect(db`select ${undefined as unknown as string} as v`).rejects.toThrow(
        /Undefined values are not allowed/,
      );
      await expect(
        db`update guest set ${db({ diet_note: undefined as unknown as string })} where event_id = ${event.id}`,
      ).rejects.toThrow(/Undefined values are not allowed/);
    });

    it("round-trips text[] and integer[] parameters through the array serializer", async () => {
      const texts = ["a", null, "NULL", "null", "", "x,y", 'q"z', "b\\c", "{br}", " sp ", "zażółć"];
      const ints = [
        [1, 2],
        [3, null],
      ];
      const row = one(
        await db<{ t: unknown; i: unknown; e: unknown }[]>`
          select ${texts}::text[] as t, ${ints}::integer[] as i, ${[]}::bigint[] as e`,
      );
      expect(row).toStrictEqual({ t: texts, i: ints, e: [] });
    });

    it("sends a timestamp string as it is and a Date as ISO (a Date is always declared timestamptz)", async () => {
      const row = one(
        await db<{ micro: string; date: string; js: string; js_type: string }[]>`
          select ${"2026-11-11T12:00:00.123456+00:00"}::timestamptz as micro, ${"2026-11-11"}::date as date,
            ${new Date("2026-11-11T12:00:00.123Z")}::timestamptz as js,
            pg_typeof(${new Date("2026-11-11T12:00:00.123Z")})::text as js_type`,
      );
      expect(row).toStrictEqual({
        micro: "2026-11-11T12:00:00.123456+00:00",
        date: "2026-11-11",
        js: "2026-11-11T12:00:00.123+00:00",
        js_type: "timestamp with time zone",
      });
    });

    it("does not support db.array(): plain JS arrays are the way", async () => {
      await expect(db`select ${db.array([1, 2])}::bigint[] as v`).rejects.toThrow(postgres.PostgresError);
      expect(one(await db<{ v: unknown }[]>`select ${[1, 2]}::bigint[] as v`).v).toStrictEqual([1, 2]);
    });

    it("sends a JS number array to a bigint[] argument (named-argument rpc)", async () => {
      const members = seating.guestIds;
      const groupId = await rpcValue<number>(db, "create_guest_group", { p_event_id: event.id, p_guest_ids: members });
      expect(typeof groupId).toBe("number");
      const rows = await db<{ id: number; group_id: number | null }[]>`
        select id, group_id from guest where id = any(${members}) order by id`;
      expect([...rows]).toStrictEqual([...members].sort((a, b) => a - b).map((id) => ({ id, group_id: groupId })));
      await db`delete from guest_group where id = ${groupId} and event_id = ${event.id}`;
    });

    it("sends json([…]) to a jsonb argument as a JSON array (rpcVoid)", async () => {
      const seats = [{ guest_id: seating.guestIds[0], table_id: seating.tableIds[0], seat: 1 }];
      expect(await rpcVoid(db, "replace_seating", { p_event_id: event.id, p_seats: json(seats) })).toBeNull();
      const rows = await db`
        select guest_id, table_id, seat from seat_assignment where event_id = ${event.id} order by guest_id`;
      expect([...rows]).toStrictEqual(seats);
      await rpcVoid(db, "replace_seating", { p_event_id: event.id, p_seats: json([]) });
    });

    it("refuses the json() marker outside the rpc helpers", async () => {
      await expect(db`select ${json([1]) as unknown as string}::jsonb as v`).rejects.toThrow(/json\(\) marks an rpc/);
      expect(one(await db<{ v: number }[]>`select 1 as v`).v).toBe(1);
    });

    it("sends a bare JS array or string to a jsonb parameter as JSON (the server-described type decides)", async () => {
      const row = await db.begin(async (tx) => {
        await tx`create temporary table pg_driver_probe (j jsonb, s jsonb, ids bigint[]) on commit drop`;
        await tx`insert into pg_driver_probe values (${[1, "a", null]}, ${"abc"}, ${[1, 2]})`;
        return one(
          await tx<{ j: unknown; j_type: string; s: unknown; ids: number[] }[]>`
            select j, jsonb_typeof(j) as j_type, s, ids from pg_driver_probe`,
        );
      });
      expect(row).toStrictEqual({ j: [1, "a", null], j_type: "array", s: "abc", ids: [1, 2] });
    });

    it("carries code, message, detail and hint of a unique violation", async () => {
      const error: unknown =
        await db`insert into guest (event_id, display_name) values (${event.id}, ${`ala ${tag}`})`.then(
          () => null,
          (reason: unknown) => reason,
        );
      expect(error).toBeInstanceOf(postgres.PostgresError);
      expect(error).toMatchObject({
        code: "23505",
        message: expect.stringContaining("guest_display_name_key") as unknown,
        detail: expect.stringContaining("already exists") as unknown,
        constraint_name: "guest_display_name_key",
      });
      expect((error as postgres.PostgresError).hint).toBeUndefined();
    });

    it("carries code, message, detail and hint of a RAISE", async () => {
      const raised: unknown = await db
        .unsafe(
          "do $$ begin raise exception 'SOMETHING_WRONG' using detail = 'the detail', hint = 'the hint', errcode = 'P0001'; end $$",
        )
        .then(
          () => null,
          (reason: unknown) => reason,
        );
      expect(raised).toBeInstanceOf(postgres.PostgresError);
      expect(raised).toMatchObject({
        code: "P0001",
        message: "SOMETHING_WRONG",
        detail: "the detail",
        hint: "the hint",
      });

      // An app function's RAISE: the message is the text the services match on.
      const groupSize: unknown = await rpcValue(db, "create_guest_group", {
        p_event_id: event.id,
        p_guest_ids: guestIds.slice(2, 3),
      }).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(groupSize).toBeInstanceOf(postgres.PostgresError);
      expect(groupSize).toMatchObject({ code: "P0001", message: "GROUP_SIZE" });
    });
  });

  describe("translation rules for the port", () => {
    it("= any(${[]}) with an empty array matches nothing, on a bigint and on a text column", async () => {
      const none: number[] = [];
      const noNames: string[] = [];
      expect([...(await db`select id from guest where event_id = ${event.id} and id = any(${none})`)]).toEqual([]);
      expect([
        ...(await db`select id from guest where event_id = ${event.id} and display_name = any(${noNames})`),
      ]).toEqual([]);
      const some = await db<{ id: number }[]>`
        select id from guest where event_id = ${event.id} and id = any(${guestIds}) order by id`;
      expect(some.map((row) => row.id)).toEqual([...guestIds].sort((a, b) => a - b));
    });

    it("insert … on conflict do nothing returning * gives only the new rows", async () => {
      const fresh = `Nowy ${tag}`;
      const rows = await db<{ id: number; display_name: string }[]>`
        insert into guest ${db([
          { event_id: event.id, display_name: `Ala ${tag}` },
          { event_id: event.id, display_name: fresh },
        ])}
        on conflict do nothing
        returning *`;
      expect(rows.map((row) => row.display_name)).toEqual([fresh]);
      await db`delete from guest where id = ${one(rows).id} and event_id = ${event.id}`;
    });

    it("one() and maybeOne() on query results", async () => {
      expect(maybeOne(await db`select id from guest where event_id = ${event.id} and id = ${-1}`)).toBeNull();
      expect(() => one([...seating.guestIds])).toThrow(/Expected exactly 1 row/);
    });
  });
});
