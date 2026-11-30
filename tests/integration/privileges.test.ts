import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPgClient, type PgClient } from "@/lib/postgres-client";

// own-postgres (phase 4): what the app's role kp_app may do on our own Postgres (db/provision.sql + the migrations'
// grants): DML on every table, USAGE/SELECT on every sequence, EXECUTE on every function it calls, `extensions` for
// the link keys, writes past RLS — and nothing more (PUBLIC executes nothing, kp_app owns and creates nothing).
//
// Runs only on a LOCAL database: DATABASE_URL must name a database ending in _local (checked here before connecting,
// so the phase 2–3 database `postgres` on 54322, where kp_app does not exist, is skipped), and current_database() is
// checked again after connecting.

const LOCAL_SUFFIX = "_local";

function localDatabaseUrl(): string | null {
  const url = process.env.DATABASE_URL;
  if (!url) {
    return null;
  }
  try {
    return decodeURIComponent(new URL(url).pathname.slice(1)).endsWith(LOCAL_SUFFIX) ? url : null;
  } catch {
    return null;
  }
}

const databaseUrl = localDatabaseUrl();

function requireUrl(): string {
  if (!databaseUrl) {
    throw new Error(`DATABASE_URL must name a database ending in ${LOCAL_SUFFIX}.`);
  }
  return databaseUrl;
}

// The functions of context/changes/own-postgres/baseline/rpc-inventory.md: every non-trigger function of the schema
// at phase 1, called by the app, the scripts or other functions (SECURITY INVOKER, so the caller needs EXECUTE).
const INVENTORY_FUNCTIONS = [
  "add_event_waiter",
  "add_restaurant_member",
  "add_restaurant_owner",
  "ai_topic_tokens",
  "ai_topic_usage",
  "apply_venue_layout",
  "apply_venue_template",
  "begin_login_attempt",
  "begin_support_access",
  "change_staff_password",
  "claim_retention_sweep",
  "close_event_rsvp",
  "copy_event_venue",
  "create_event_from_template",
  "create_guest_group",
  "create_restaurant_with_owner",
  "create_venue_template",
  "delete_guest",
  "delete_quiz_question",
  "end_support_access",
  "event_has_guest_data",
  "expired_guest_data_events",
  "guest_data_expired",
  "guest_order_lines",
  "guest_published_table_id",
  "guest_rsvp_state",
  "issue_member_link",
  "issue_owner_link",
  "issue_staff_token",
  "platform_restaurant_list",
  "publish_seating",
  "purge_event_guest_data",
  "quiz_board",
  "quiz_guest_state",
  "quiz_options_valid",
  "quiz_run_action",
  "quiz_tv_state",
  "quiz_tv_version",
  "record_support_access",
  "redeem_staff_token",
  "remove_restaurant_member",
  "replace_seating",
  "reserve_ai_topic",
  "reset_counts",
  "reset_event",
  "retention_change_preview",
  "save_guest_guess",
  "save_guest_guess_with_place",
  "save_guest_rsvp",
  "save_quiz_answer",
  "seat_guest",
  "set_event_menu",
  "set_event_module_unlock",
  "set_event_rsvp_options",
  "set_order_pieces",
  "set_restaurant_member_role",
  "team_account_exclusive",
  "team_lock_actor",
  "team_role_invites",
  "team_role_manages",
  "team_target_role",
];

const KEY_FORMAT = /^[A-Za-z0-9_-]{24}$/;

class Rollback extends Error {}

describe.skipIf(!databaseUrl)("kp_app privileges on our own Postgres", () => {
  let db: PgClient;

  beforeAll(async () => {
    db = createPgClient(requireUrl(), { max: 1 });
    const [{ database }] = await db<{ database: string }[]>`select current_database() as database`;
    if (!database.endsWith(LOCAL_SUFFIX)) {
      throw new Error(`Refusing to run: current_database() is ${database}, not a ${LOCAL_SUFFIX} database.`);
    }
  });

  afterAll(async () => {
    await db.end({ timeout: 5 });
  });

  it("connects as kp_app to a _local database whose own time zone is UTC", async () => {
    const [session] = await db<{ role: string; database: string; timeZone: string }[]>`
      select current_user as role, current_database() as database, current_setting('TimeZone') as "timeZone"
    `;
    expect(session.role).toBe("kp_app");
    expect(session.database.endsWith(LOCAL_SUFFIX)).toBe(true);
    expect(session.timeZone).toBe("UTC");

    // The app's client asks for UTC itself; a client that sets nothing gets the database's default.
    const plain = postgres(requireUrl(), { max: 1, onnotice: () => undefined });
    try {
      const [defaults] = await plain<{ timeZone: string }[]>`select current_setting('TimeZone') as "timeZone"`;
      expect(defaults.timeZone).toBe("UTC");
    } finally {
      await plain.end({ timeout: 5 });
    }
  });

  it("has SELECT, INSERT, UPDATE and DELETE on every table of public, and no TRUNCATE, REFERENCES or TRIGGER", async () => {
    const rows = await db<{ name: string; privilege: string; granted: boolean }[]>`
      select c.relname as name, p.privilege, has_table_privilege(c.oid, p.privilege) as granted
        from pg_catalog.pg_class c
       cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'])
             as p (privilege)
       where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
    `;
    const dml = new Set(["SELECT", "INSERT", "UPDATE", "DELETE"]);
    // The 38 tables of the phase-1 baseline at least.
    expect(new Set(rows.map((row) => row.name)).size).toBeGreaterThanOrEqual(38);
    expect(rows.filter((row) => dml.has(row.privilege) && !row.granted).map((row) => row.name)).toEqual([]);
    expect(rows.filter((row) => !dml.has(row.privilege) && row.granted).map((row) => row.name)).toEqual([]);
  });

  it("has USAGE and SELECT on every sequence of public", async () => {
    const rows = await db<{ name: string; privilege: string; granted: boolean }[]>`
      select c.relname as name, p.privilege, has_sequence_privilege(c.oid, p.privilege) as granted
        from pg_catalog.pg_class c
       cross join unnest(array['USAGE', 'SELECT']) as p (privilege)
       where c.relnamespace = 'public'::regnamespace and c.relkind = 'S'
    `;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((row) => !row.granted).map((row) => `${row.name} ${row.privilege}`)).toEqual([]);
  });

  it("may execute every function of the RPC inventory and every other non-trigger function; PUBLIC executes none", async () => {
    const rows = await db<{ name: string; trigger: boolean; granted: boolean; publicGranted: boolean }[]>`
      select f.proname as name,
             f.prorettype = 'trigger'::regtype as trigger,
             has_function_privilege(f.oid, 'EXECUTE') as granted,
             has_function_privilege('public', f.oid, 'EXECUTE') as "publicGranted"
        from pg_catalog.pg_proc f
       where f.pronamespace = 'public'::regnamespace
    `;
    const callable = rows.filter((row) => !row.trigger);
    expect(INVENTORY_FUNCTIONS.filter((name) => !callable.some((row) => row.name === name))).toEqual([]);
    expect(callable.filter((row) => !row.granted).map((row) => row.name)).toEqual([]);
    // Trigger functions need no EXECUTE: Postgres checks it at CREATE TRIGGER (as kp_owner), not when a trigger fires.
    expect(rows.filter((row) => row.publicGranted).map((row) => row.name)).toEqual([]);
  });

  it("owns nothing and cannot create a table in public", async () => {
    const [{ owned }] = await db<{ owned: number }[]>`
      select (select count(*) from pg_catalog.pg_class where relowner = current_user::regrole)
           + (select count(*) from pg_catalog.pg_proc where proowner = current_user::regrole)
           + (select count(*) from pg_catalog.pg_namespace where nspowner = current_user::regrole)
           + (select count(*) from pg_catalog.pg_database where datdba = current_user::regrole) as owned
    `;
    expect(owned).toBe(0);
    await expect(db`create table public.kp_app_probe (id integer)`).rejects.toMatchObject({ code: "42501" });
  });

  it("writes past RLS and issues link keys through extensions.gen_random_bytes (rolled back)", async () => {
    let probe: { restaurantId: number; keys: string[]; seen: number; replaced: number; newKey: string } | undefined;

    await expect(
      db.begin(async (tx) => {
        const [restaurant] = await tx<{ id: number }[]>`
          insert into public.restaurant (name) values ('Privileges probe') returning id
        `;
        const [event] = await tx<{ id: number; organizerKey: string; tvKey: string; restaurantKey: string }[]>`
          insert into public.event (name, restaurant_id) values ('Privileges probe', ${restaurant.id})
          returning id, organizer_key as "organizerKey", tv_key as "tvKey", restaurant_key as "restaurantKey"
        `;
        const [guest] = await tx<{ id: number; accessKey: string }[]>`
          insert into public.guest (event_id, display_name) values (${event.id}, 'Anna')
          returning id, access_key as "accessKey"
        `;
        // Every table has RLS on and no policies: only BYPASSRLS sees the rows just written.
        const [{ seen }] = await tx<{ seen: number }[]>`
          select count(*)::integer as seen from public.event where id = ${event.id}
        `;
        // A key-issuing function: the guestLinks reset replaces every guest key with extensions.gen_random_bytes.
        const [{ result }] = await tx<{ result: { guestKeysReplaced: number } }[]>`
          select public.reset_event(${event.id}, ${["guestLinks"]}::text[], '[]'::jsonb) as result
        `;
        const [after] = await tx<{ accessKey: string }[]>`
          select access_key as "accessKey" from public.guest where id = ${guest.id}
        `;
        probe = {
          restaurantId: restaurant.id,
          keys: [event.organizerKey, event.tvKey, event.restaurantKey, guest.accessKey],
          seen,
          replaced: result.guestKeysReplaced,
          newKey: after.accessKey !== guest.accessKey ? after.accessKey : "",
        };
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);

    expect(probe).toBeDefined();
    if (!probe) {
      return;
    }
    for (const key of [...probe.keys, probe.newKey]) {
      expect(key).toMatch(KEY_FORMAT);
    }
    expect(probe.seen).toBe(1);
    expect(probe.replaced).toBe(1);
    const [{ left }] = await db<{ left: number }[]>`
      select count(*)::integer as left from public.restaurant where id = ${probe.restaurantId}
    `;
    expect(left).toBe(0);
  });
});
