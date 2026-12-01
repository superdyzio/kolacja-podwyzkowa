import postgres from "postgres";
import { beforeAll, describe, expect, it } from "vitest";
import type { DbClient } from "@/lib/postgres-client";
import { hasLocalDb, localDb } from "./helpers";
import { localDbUrl } from "./local-pg";

// own-postgres (phase 4): what the app's role kp_app may do on our own Postgres (db/provision.sql + the migrations'
// grants): DML on every table, USAGE/SELECT on every sequence, EXECUTE on every function it calls, `extensions` for
// the link keys, writes past RLS — and nothing more (PUBLIC executes nothing, kp_app owns and creates nothing). And the
// other side: nobody else reaches anything in public — not PUBLIC (every role, and so every role created later), not
// any other role but kp_owner and kp_app (superusers aside); every table has RLS on and no policies. All of it is read
// from the catalog as kp_app. Runs only on a _local database (tests/setup/database-guard.ts).

const LOCAL_SUFFIX = "_local";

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

// What the anonymous-access probes of phases 1–3 named (HTTP requests without a key to the old hosting's REST API,
// gone with it), and the test file each probe lived in. Each object is now checked in the catalog: it exists, and
// nobody but kp_owner and kp_app holds any privilege on it (a table: RLS on, no policies, as the probes' "empty
// answer" fallback relied on).
const PROBED_TABLES: Record<string, string> = {
  event: "access, guess-schema, guest-access",
  restaurant: "isolation",
  guest: "guest-schema, guest-access",
  guest_group: "guest-schema",
  venue_plan: "venue-schema",
  venue_room: "venue-schema",
  venue_table: "venue-schema",
  seat_assignment: "seating-schema",
  seating_snapshot: "seating-schema",
  seating_snapshot_table: "seating-schema",
  seating_snapshot_seat: "seating-schema",
  question: "question-schema",
  guess: "guess-schema",
  ai_topic: "ai-topic-schema",
  drink_item: "drinks",
  tv_spotlight: "tv-spotlight",
};
const PROBED_COLUMNS: Record<string, string> = {
  "event.organizer_key": "access",
  "event.tv_key": "access",
  "event.guest_access_enabled": "guest-access",
  "event.guess_intake_open": "guess-schema",
  "event.correct_amount_grosze": "guess-schema",
  "guest.access_key": "guest-access",
};
const PROBED_FUNCTIONS: Record<string, string> = {
  reset_counts: "reset",
  reset_event: "reset",
  replace_seating: "draw",
  reserve_ai_topic: "ai-topic-schema",
  ai_topic_usage: "ai-topic-schema",
  ai_topic_tokens: "ai-topic-schema",
  seat_guest: "seating-schema",
  publish_seating: "seating-schema",
  save_guest_guess: "guess-schema",
  save_guest_guess_with_place: "guess-schema",
  create_guest_group: "guest-schema",
};

const KEY_FORMAT = /^[A-Za-z0-9_-]{24}$/;

class Rollback extends Error {}

// One privilege someone other than kp_owner and kp_app holds on an object of public. `object` is the table, sequence
// or function name, or `table.column`.
interface OutsideAccess {
  kind: "table" | "column" | "sequence" | "function";
  object: string;
  holder: string;
  privilege: string;
}

// Everyone else's access to public, from two sides:
// - effective privileges (memberships and PUBLIC included) of PUBLIC and of every ordinary role but kp_owner and
//   kp_app — superusers bypass privileges anyway, and the predefined pg_* roles reach nothing unless someone is their
//   member (checked separately);
// - every ACL entry naming anyone but kp_owner and kp_app (PUBLIC included), with a NULL ACL read as its default
//   (for a function that default is EXECUTE for PUBLIC).
async function outsideAccess(db: DbClient): Promise<OutsideAccess[]> {
  const rows = await db<OutsideAccess[]>`
    with holders as (
      select 'public'::name as holder, 'PUBLIC' as label
      union all
      select r.rolname, r.rolname::text from pg_catalog.pg_roles r
       where not r.rolsuper and r.rolname not in ('kp_owner', 'kp_app') and r.rolname !~ '^pg_'
    ),
    relations as (
      select c.oid, c.relname::text as name, c.relkind, c.relacl, c.relowner from pg_catalog.pg_class c
       where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
    ),
    effective as (
      select 'table' as kind, t.name as object, h.label as holder, p.privilege
        from relations t
       cross join holders h
       cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'])
             as p (privilege)
       where t.relkind <> 'S' and has_table_privilege(h.holder, t.oid, p.privilege)
      union all
      select 'column', t.name || '.' || a.attname, h.label, p.privilege
        from relations t
        join pg_catalog.pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
       cross join holders h
       cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) as p (privilege)
       where t.relkind <> 'S' and has_column_privilege(h.holder, t.oid, a.attnum, p.privilege)
      union all
      select 'sequence', t.name, h.label, p.privilege
        from relations t
       cross join holders h
       cross join unnest(array['USAGE', 'SELECT', 'UPDATE']) as p (privilege)
       where t.relkind = 'S' and has_sequence_privilege(h.holder, t.oid, p.privilege)
      union all
      select 'function', f.proname::text, h.label, 'EXECUTE'
        from pg_catalog.pg_proc f
       cross join holders h
       where f.pronamespace = 'public'::regnamespace and has_function_privilege(h.holder, f.oid, 'EXECUTE')
    ),
    acl as (
      select 'table' as kind, t.name as object, e.grantee, e.privilege_type as privilege
        from relations t
       cross join lateral aclexplode(coalesce(t.relacl, acldefault('r', t.relowner))) e
       where t.relkind <> 'S'
      union all
      select 'sequence', t.name, e.grantee, e.privilege_type
        from relations t
       cross join lateral aclexplode(coalesce(t.relacl, acldefault('s', t.relowner))) e
       where t.relkind = 'S'
      union all
      -- A column has no default ACL: NULL = no column grants.
      select 'column', t.name || '.' || a.attname, e.grantee, e.privilege_type
        from relations t
        join pg_catalog.pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
       cross join lateral aclexplode(a.attacl) e
      union all
      select 'function', f.proname::text, e.grantee, e.privilege_type
        from pg_catalog.pg_proc f
       cross join lateral aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) e
       where f.pronamespace = 'public'::regnamespace
    )
    select kind, object, holder, privilege from effective
    union
    select a.kind, a.object, coalesce(r.rolname::text, 'PUBLIC'), a.privilege
      from acl a
      left join pg_catalog.pg_roles r on r.oid = a.grantee
     where a.grantee = 0 or r.rolname not in ('kp_owner', 'kp_app')
    order by 1, 2, 3, 4
  `;
  return [...rows];
}

const describeAccess = (rows: readonly OutsideAccess[]): string[] =>
  rows.map((row) => `${row.kind} ${row.object}: ${row.holder} ${row.privilege}`);

describe.skipIf(!hasLocalDb)("kp_app privileges on our own Postgres", () => {
  let db: DbClient;
  let outside: OutsideAccess[] = [];

  beforeAll(async () => {
    db = localDb();
    outside = await outsideAccess(db);
  });

  it("connects as kp_app to a _local database whose own time zone is UTC", async () => {
    const [session] = await db<{ role: string; database: string; timeZone: string }[]>`
      select current_user as role, current_database() as database, current_setting('TimeZone') as "timeZone"
    `;
    expect(session.role).toBe("kp_app");
    expect(session.database.endsWith(LOCAL_SUFFIX)).toBe(true);
    expect(session.timeZone).toBe("UTC");

    // The app's client asks for UTC itself; a client that sets nothing gets the database's default.
    const url = localDbUrl();
    if (!url) {
      throw new Error("unreachable: the suite is skipped without a local database");
    }
    const plain = postgres(url, { max: 1, onnotice: () => undefined });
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

  describe("nobody else reaches public", () => {
    it("PUBLIC holds no privilege on any table, column, sequence or function", () => {
      expect(describeAccess(outside.filter((row) => row.holder === "PUBLIC"))).toEqual([]);
    });

    it("no role but kp_owner and kp_app (and superusers) holds any privilege on them", () => {
      expect(describeAccess(outside)).toEqual([]);
    });

    it("everything in public belongs to kp_owner", async () => {
      const rows = await db<{ object: string; owner: string }[]>`
        select c.relname as object, c.relowner::regrole::text as owner
          from pg_catalog.pg_class c where c.relnamespace = 'public'::regnamespace
        union all
        select f.proname, f.proowner::regrole::text
          from pg_catalog.pg_proc f where f.pronamespace = 'public'::regnamespace
        union all
        select n.nspname, n.nspowner::regrole::text from pg_catalog.pg_namespace n where n.nspname = 'public'
      `;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.filter((row) => row.owner !== "kp_owner").map((row) => `${row.object}: ${row.owner}`)).toEqual([]);
    });

    it("no ordinary role is a member of kp_owner, kp_app or a predefined role that reads or writes all data", async () => {
      const rows = await db<{ member: string; role: string }[]>`
        select m.member::regrole::text as member, m.roleid::regrole::text as role
          from pg_catalog.pg_auth_members m
          join pg_catalog.pg_roles r on r.oid = m.member
         where m.roleid in ('kp_owner'::regrole, 'kp_app'::regrole, 'pg_read_all_data'::regrole,
                            'pg_write_all_data'::regrole)
           and not r.rolsuper
      `;
      expect(rows.map((row) => `${row.member} in ${row.role}`)).toEqual([]);
    });

    it("every table has RLS on and no policies", async () => {
      const rows = await db<{ name: string; rls: boolean; policies: number }[]>`
        select c.relname as name, c.relrowsecurity as rls,
               (select count(*) from pg_catalog.pg_policy p where p.polrelid = c.oid)::integer as policies
          from pg_catalog.pg_class c
         where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
      `;
      expect(rows.length).toBeGreaterThanOrEqual(38);
      expect(rows.filter((row) => !row.rls || row.policies > 0).map((row) => row.name)).toEqual([]);
    });

    it.each(Object.entries(PROBED_TABLES))(
      "table %s (probed in %s): exists, RLS on, no policies, nobody else reaches it or its columns",
      async (table) => {
        const [row] = await db<{ rls: boolean; policies: number }[]>`
          select c.relrowsecurity as rls,
                 (select count(*) from pg_catalog.pg_policy p where p.polrelid = c.oid)::integer as policies
            from pg_catalog.pg_class c
           where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relname = ${table}
        `;
        expect(row).toEqual({ rls: true, policies: 0 });
        const reached = outside.filter(
          (access) =>
            (access.kind === "table" && access.object === table) ||
            (access.kind === "column" && access.object.startsWith(`${table}.`)),
        );
        expect(describeAccess(reached)).toEqual([]);
      },
    );

    it.each(Object.entries(PROBED_COLUMNS))(
      "column %s (probed in %s): exists, nobody else reaches it",
      async (column) => {
        const [table, name] = column.split(".");
        const [{ found }] = await db<{ found: boolean }[]>`
        select exists (
          select 1 from pg_catalog.pg_attribute a
           where a.attrelid = to_regclass(${`public.${table}`}) and a.attname = ${name} and not a.attisdropped
        ) as found
      `;
        expect(found).toBe(true);
        const reached = outside.filter(
          (access) =>
            (access.kind === "column" && access.object === column) ||
            (access.kind === "table" && access.object === table),
        );
        expect(describeAccess(reached)).toEqual([]);
      },
    );

    it.each(Object.entries(PROBED_FUNCTIONS))(
      "function %s (probed in %s): exists, kp_app may execute it, nobody else may",
      async (name) => {
        const rows = await db<{ granted: boolean }[]>`
          select has_function_privilege(f.oid, 'EXECUTE') as granted
            from pg_catalog.pg_proc f
           where f.pronamespace = 'public'::regnamespace and f.proname = ${name}
        `;
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((row) => row.granted)).toBe(true);
        const reached = outside.filter((access) => access.kind === "function" && access.object === name);
        expect(describeAccess(reached)).toEqual([]);
      },
    );
  });
});
