import type postgres from "postgres";
import type { PgClient } from "@/lib/postgres-client";

// Small helpers for the PostgREST conveniences the ported code relied on, so the queries themselves stay plain SQL
// (own-postgres). Type-only imports, so the scripts can import it under `node --experimental-strip-types`.
//
// Errors are postgres.js's `PostgresError` (`code`, `message`, `detail`, `hint` — PostgREST's `details` is `detail`
// here), thrown as they are: "DB errors throw" stays the rule.

// A client or a transaction handle (`db.begin(async (tx) => …)`).
export type PgQueryable = PgClient | postgres.TransactionSql;

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

// Function names and argument names go into the SQL text as identifiers, so only plain lower-case names pass.
export function assertIdentifier(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new TypeError(`Invalid SQL identifier: ${JSON.stringify(name)}`);
  }
  return name;
}

function jsonArgMisused(): Error {
  return new TypeError("json() marks an rpc argument only: in a query, use db.json(value)");
}

// Marks a `jsonb` argument of an rpc call. (A plain JS array goes as a Postgres array — to a `bigint[]`, `integer[]` or
// `text[]` argument.) The marker means nothing outside the rpc helpers: interpolated into a query by itself it throws
// instead of being sent as {"value": …}.
export class JsonArg {
  readonly value: unknown;

  constructor(value: unknown) {
    this.value = value;
  }

  toJSON(): never {
    throw jsonArgMisused();
  }

  toString(): never {
    throw jsonArgMisused();
  }
}

export function json(value: unknown): JsonArg {
  return new JsonArg(value);
}

export type RpcArg = string | number | boolean | null | Date | readonly (string | number | boolean | null)[] | JsonArg;

export type RpcArgs = Readonly<Record<string, RpcArg>>;

// `public.<name>(arg => $1, …)` with named arguments, as a fragment for the helpers below.
function rpcCall(db: PgQueryable, name: string, args: RpcArgs): postgres.PendingQuery<postgres.Row[]> {
  assertIdentifier(name);
  const list = Object.entries(args).map(([key, value], index) => {
    assertIdentifier(key);
    const param = value instanceof JsonArg ? db.json(value.value as postgres.JSONValue) : value;
    return index === 0 ? db`${db(key)} => ${param}` : db`, ${db(key)} => ${param}`;
  });
  return list.length === 0 ? db`public.${db(name)}()` : db`public.${db(name)}(${list})`;
}

// A function returning a scalar or `jsonb`: the value itself (null when the function returns null), like `.rpc()`.
export async function rpcValue<T = unknown>(db: PgQueryable, name: string, args: RpcArgs = {}): Promise<T> {
  const rows = await db<{ value: T }[]>`select ${rpcCall(db, name, args)} as value`;
  return one(rows).value;
}

// A function returning a table (`returns table (…)` / `setof`): one object per row keyed by the output columns, like
// `.rpc()` — also for a single-column table (`expired_guest_data_events` → `[{ event_id }]`).
export async function rpcRows<T extends object = postgres.Row>(
  db: PgQueryable,
  name: string,
  args: RpcArgs = {},
): Promise<T[]> {
  const rows = await db<T[]>`select * from ${rpcCall(db, name, args)}`;
  return [...rows];
}

// A `void` function: null, like `.rpc()`'s data.
export async function rpcVoid(db: PgQueryable, name: string, args: RpcArgs = {}): Promise<null> {
  await db`select ${rpcCall(db, name, args)}`;
  return null;
}

// ---- Errors ----------------------------------------------------------------------------------------------------------
// A query throws (PostgREST's `{ error }` is gone): services catch, test these and re-throw their own error class.

// The text of whatever was thrown: a PostgresError's server message (a RAISE's own text, e.g. "ACCOUNT_NOT_FOUND"), a
// connection failure's, or a `{ message }` object's.
export function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}

// The SQLSTATE of a PostgresError ("23505", "23503", "P0001", …), else null (a connection error's `code` such as
// "ECONNREFUSED" is not one).
export function sqlState(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return /^[0-9A-Z]{5}$/.test(error.code) ? error.code : null;
  }
  return null;
}

// Exactly one row, like supabase-js `.single()`; 0 or more rows throw.
export function one<T>(rows: readonly T[]): T {
  if (rows.length !== 1) {
    throw new Error(`Expected exactly 1 row, got ${rows.length}`);
  }
  return rows[0];
}

// The row or null, like supabase-js `.maybeSingle()`; more than one row throws.
export function maybeOne<T>(rows: readonly T[]): T | null {
  if (rows.length > 1) {
    throw new Error(`Expected at most 1 row, got ${rows.length}`);
  }
  return rows.length === 0 ? null : rows[0];
}
