# Own Postgres for the M-2 platform — Implementation Plan

> Brief: `plan-brief.md` · Frame: `frame.md` · Launch steps: `launch-checklist.md` (all in this folder).
> Gate: the user approved this plan on 2026-11-30. PR #4 is not merged separately: `feature/own-postgres` stays on top of
> `overnight/m2`, and one PR `feature/own-postgres` → `main` carries M-2 and this change. The user merges it.

## Overview

The M-2 platform goes live for one restaurant with no Supabase. The work has two parts:

- **Port the data layer.** supabase-js → PostgREST is replaced by a direct Postgres driver, postgres.js (`postgres`).
  Every reader must still see exactly the values and shapes it gets today.
- **Move the hosting to the user's seohost VPS.** The whole app runs there: one Node process and PostgreSQL 17 on the
  same box, behind a TLS reverse proxy. Lambda, the Supabase CLI and the Supabase role names in the SQL all go.

## Current State Analysis

What exists today (from `frame.md`, verified 2026-11-28/29):

- **Data access.** All of it goes through `src/lib/supabase-client.ts` (`createServiceClient`) and `src/lib/db.ts`
  (`getDb()`, which builds a new client on every call). The volume:
  - 183 table queries in 33 files of `src/lib`, plus 52 `.rpc()` calls;
  - 45 `getDb()` calls in 37 files (pages, routes, middleware, guards);
  - 75 non-test files that import `DbClient` or `getDb`.

  The guards return the client as `db`: `organizerApi` (`src/lib/organizer-api.ts:9-18`), `panel-api.ts:39,55-59`,
  `waiter-api.ts` and the rest.
- **Tests.** 38 of the 44 integration files call `.from`/`.rpc` themselves. `tests/integration/helpers.ts:7-37` lets
  them run only when `SUPABASE_URL` is on `127.0.0.1`/`localhost`.
- **Scripts.** They have no dependencies and talk to `/rest/v1` with `fetch`:
  - `scripts/lib/platform.mjs:12-67`: `readDbEnv` and `rest()`; two `Prefer` upserts at :131 and :274; a clock check
    from the HTTP `Date` header at :311 and :340;
  - `scripts/load-local.mjs:273`: a raw REST DELETE;
  - `scripts/local-env.mjs`: signs a `service_role` JWT;
  - `scripts/create-event.mjs:11`: already imports TypeScript from `src/` under `--experimental-strip-types`.
- **Migrations.**
  - 39 files in `supabase/migrations/`; 35 of them name Supabase roles, with 130 revokes and 87 grants to
    `service_role`.
  - pgcrypto is created `with schema extensions` (`20261027040000_guest_links.sql:15`), and
    `extensions.gen_random_bytes` is called 10 times.
  - There are no `security definer` functions, no `auth.*`, `pg_cron`, `pg_net`, `concurrently` or
    `alter type … add value`.
  - The schema holds 38 tables, all with RLS on and no policies, 70 functions and 10 triggers.
- **The local Supabase database** (read 2026-11-29): PostgreSQL 17.11, `TimeZone=UTC`, ICU locale `en-US` (provider `i`),
  `DateStyle=ISO, MDY`.
  - Role `postgres`: not a superuser, BYPASSRLS. Role `service_role`: BYPASSRLS.
  - Extensions: pgcrypto and uuid-ossp in `extensions` (only pgcrypto is used), plus pg_stat_statements.
  - Column types in use: `bigint`, `bigint[]`, `boolean`, `date`, `double precision`, `integer`, `integer[]`, `jsonb`,
    `smallint`, `text`, `text[]`, `timestamptz`. There are no `numeric` columns and no `timestamp` without time zone.
  - Almost every id is `bigint`.
- **CI** (`.github/workflows/ci.yml`): job `ci` (lint, check, unit tests, build) and job `smoke` (Supabase CLI stack →
  `env:local` → all tests → build → preview + smoke → `supabase stop`).
- **Deploy.**
  - `npm run package:lambda` and `npm run deploy:aws` (`scripts/lib/aws-deploy.mjs`): a Function URL, the Lambda Web
    Adapter and an EventBridge schedule that POSTs `{job:"guest-data-retention", token}` to `/api/jobs/retention`
    (`src/pages/api/jobs/retention.ts:18-35`).
  - The M-2 code has never been deployed. The deployed Lambda runs v1 against the old project.
- **Proxy trust.** `astro.config.mjs:40-47` sets `security.allowedDomains: [{ protocol: "https" }]`, so Astro trusts
  `X-Forwarded-Proto: https` and any `X-Forwarded-Host`. They feed `Astro.url.origin` (QR codes and guest links), the
  CSRF check and the cookie `Secure` flag.

### Key Discoveries

- **Format parity probe (2026-11-29, one `event` row).** PostgREST and Postgres's `to_json` return byte-identical JSON:
  `{"id":3225,"event_date":"2026-11-11","created_at":"2026-11-11T12:06:54.197263+00:00",…}`. A driver's text output
  differs: `2026-11-11 12:06:54.197263+00`. postgres.js also turns `date`/`timestamptz` into `Date` objects and returns
  `int8` as a string by default.

  So with default settings every `===` on an id, every date-string comparison (`src/lib/events/dates.ts:54-60`,
  `src/lib/privacy/rules.ts:52`) and every bigint sum (`src/lib/ai-topics/service.ts:230` → `cost.ts:50`) would break
  silently.
- **Error contract.** postgres.js `PostgresError` has `code` (SQLSTATE), `message`, `detail` and `hint`; PostgREST
  calls the third one `details`.
  - The SQLSTATE checks (20) and the RAISE-text matches (34) keep working.
  - `seating/service.ts:127` reads `error.details`.
  - `orders/drinks-service.ts:12` accepts `PGRST205` and `42P01`.
- **Behaviour the code relies on:**
  - `max_rows = 1000`, which `seating/service.ts:434-486` pages around;
  - `ignoreDuplicates` upserts return only the new rows (`questions/service.ts:132,194`);
  - `Date.parse(updated_at)` as a cache version (`branding/service.ts:34`, `venue/service.ts:140,216`,
    `seating/service.ts:360`);
  - a JS array passed as a `jsonb` argument (`seating/service.ts:514`);
  - 19 embedded joins: `auth/service.ts:124` (`!fkey` hint), :251, :336, :366 and :397; `access/resolve.ts:173`
    (two-level nest via `RETENTION_COLUMNS` :78); `orders/service.ts:42` (one-to-many); `guesses/service.ts:210`;
    `waiter-api.ts:41`; `privacy/export-service.ts:34`; `privacy/service.ts:234`; `event-waiters/service.ts:212`;
    `guest-links/service.ts:96`; `team/service.ts:43`; `rsvp/service.ts:94,132,167`; `events/service.ts:75`;
    `scripts/lib/platform.mjs:153,368`.
- **The Supabase stack is still running locally** (`supabase_db_10x-astro-starter`, Postgres on 54322). Host port 5432 is
  taken by another project (`zb-pgsql`).
- **Write side.** supabase-js serialises with `JSON.stringify`, so an `undefined` value means "leave the column out"
  (its default on insert, unchanged on update). postgres.js throws on `undefined` unless told otherwise, which is the
  loud failure we want.

## Desired End State

- One Node process (`@astrojs/node` standalone, Node 24) runs from `/srv/kolacja/current` on the VPS. It listens on
  `127.0.0.1:4321` behind Caddy (or a vhost in an existing nginx), which terminates TLS and keeps no access log.
- PostgreSQL 17 on the same box listens on localhost only. The app connects as `kp_app` and migrations run as
  `kp_owner`.
- Every service reads and writes through postgres.js with value converters equal to `to_json`. The snapshot tests from
  phase 1 pass unchanged, and so do the full suite and the 894-check smoke run as `kp_app` on `kp_local`.
- Migrations live in `db/migrations/` and are applied by `npm run db:migrate`, which keeps a checksum ledger
  (`kp_meta.migration`). `npm run deploy:vps` refuses to ship code whose migrations are missing from the target.
- The nightly retention is a systemd timer. Nightly dumps are encrypted with age and go to S3 with a 14-day expiry.
- Nothing in `src/`, `tests/`, `scripts/`, CI or the docs depends on Supabase or Lambda. Historical mentions in
  `context/` stay.

**Verify:** `grep -rniE "supabase|service_role|lambda" src tests scripts db .github CLAUDE.md README.md docs/architecture`
→ only the allowed historical lines (the archive project in docs). `npm run db:status` shows everything in sync.
`npm test` and `npm run smoke` are green on `kp_local`. The launch checklist's section 6–9 checks pass on the real host.

## What We're NOT Doing

- No PostgREST in any form, no supabase-js, and no in-house copy of the supabase-js query-builder API.
- No query redesign. The two documented levers in `scale-and-deploy.md` ("Levers") come in only if the VPS load test
  fails.
- No change to product behaviour, limits (150 guests, the 4 MB plan image), the access matrix or UI texts, apart from
  the legal drafts and the docs.
- No AWS compute, RDS, Aurora, CloudFront or Route 53. AWS is used only for one S3 bucket of encrypted backups.
- **Untouched:** the old Supabase project `eaubtfkoehpekdckhnxf`, the deployed Lambda `kolacja-podwyzkowa`, its Function
  URL and the dinner's QR cards. Deleting them later is the user's call.
- No data migration from the archive. The production database starts empty.
- No Docker in production, no PgBouncer, no replication or HA, and no monitoring stack beyond journald, `systemctl
  --failed` and the timers.
- No zero-downtime deploys. A restart takes about 1–2 s, so deploys happen outside event hours.
- Buying the domain (the user does it), and the two open product decisions (separate changes `admin-owner-guard` and
  `reset-keeps-rsvp`, see the launch checklist, section 16).

## Options Compared (Step 1 of the brief)

| Option | Monthly cost | Why not / why |
| --- | --- | --- |
| **Chosen: whole app + Postgres on the VPS** | 0 extra on the existing seohost plan (1C_2G = 50 PLN, 1C_1G = 45 PLN). S3 about a few cents (estimate). Domain: a yearly fee | No remote-DB latency and no pooler gap. The 6 MB payload limit, the Function URL, the Lambda Web Adapter and EventBridge all disappear |
| VPS Postgres + Lambda over the internet | $0 only up to about 1 event a month (1M Lambda requests/month free; one event ≈ 870k requests an evening) | Postgres must face the internet with TLS, because Lambda has no fixed IP. Each Lambda instance holds its own connection. About 16 sequential queries × 15–22 ms RTT ≈ +0.3 s on a guest's 200 answer. A domain needs CloudFront with a static `X-Forwarded-Host`, ACM in us-east-1 and DNS |
| AWS RDS + Lambda | Legacy account: the RDS free year ended by 2026-07-14, so db.t4g.micro ≈ $14 plus storage (estimate). New account: credits, then the Free plan ends after 6 months and the account closes. A public IPv4 is $3.65 | No permanent $0. The NAT-free network (dual-stack, egress-only IGW) works but adds setup |
| A: keep supabase-js, run PostgREST ourselves | As chosen + one more process | Closed by the user: "no Supabase" covers the npm client libraries |
| Aurora DSQL | — | No PL/pgSQL and no triggers, so the 70 functions and 10 triggers rule it out |

The chosen option against each heading of the brief:

1. **Cost.**
   - VPS: 0 extra. If the load test still fails after the two levers, the plan is picked by the failure type:
     memory-bound (swap, OOM) → 1C_4G (60 PLN a month); CPU-bound (the vCPU at 100%) → 2C_4G (80 PLN). Either needs
     the user's yes.
   - S3: Standard in eu-central-1, a few MB kept 14 days. Cents (estimate).
   - Domain: yearly, bought by the user.
   - The seohost backup add-on is not needed.
2. **Backups and restore.** `ops/vps/backup.sh` runs nightly at 04:45 Europe/Warsaw:
   - `pg_dump -Fc kp_prod`, encrypted with `age` to a public key; the private key stays offline with the user;
   - 7 local copies in `/var/backups/kolacja` (0600), plus an upload to S3 (put-only key, 14-day lifecycle);
   - the runbook adds a manual backup before each event;
   - restore drill: decrypt, `pg_restore` into `kp_restore_local`, compare row counts;
   - after a real restore: `npm run retention -- --remote`, then re-apply guest erasures made after the dump.
3. **TLS and firewall.**
   - TLS ends at the proxy: Caddy's automatic HTTPS, or the existing nginx with its certificate tool.
   - Node (127.0.0.1:4321) and Postgres (localhost) never face the network, so the DB needs no TLS.
   - Firewall: only 22/80/443, added to the existing rules after reading them.
4. **Migrations.** The user runs `npm run db:migrate -- --remote` from the laptop through `ssh -L 55433:127.0.0.1:5432`
   as `kp_owner`. The ledger has checksums and an advisory lock, and each file runs in its own transaction. Order: always
   before `deploy:vps`, which refuses otherwise.
5. **CI.**
   - The `smoke` job gets a `postgres:17` service container (ICU `en-US`, UTC), then `psql -f db/provision.sql` and
     `npm run db:migrate`.
   - The Supabase CLI and the `supabase stop` step go.
   - Still no deploy job and no secrets.
6. **Tests.** Same suites:
   - integration tests connect as `kp_app` to `kp_local`;
   - new: the driver test (value parity with `to_json`) and the privilege test;
   - the phase-1 snapshots stay as the regression guard.
7. **Guards (smoke, demo, load, integration tests).** After connecting they read `current_database()` and require the
   name to end in `_local`. Smoke, demo and load also keep the localhost `BASE_URL` check. `platform:admin` and
   `retention` need `--remote` for any other database. Unlike the host-based guard, this one survives an SSH tunnel
   and a production DB on `127.0.0.1`.
8. **CLAUDE.md.**
   - Hard rules: new table and function grants name `kp_app`, migrations live in `db/migrations/`, the in-place edit
     window is closed, plus the guard rule.
   - Commands: `db:*` and `deploy:vps` replace `env:local`, `package:lambda` and `deploy:aws`.
   - Architecture, Data access, Environment and CI sections.
9. **tech-stack.md.** A new section „Wdrożenie i baza (zmiana 2026-11-30)”. The older sections stay as history.
10. **README.** „Wdrożenie na AWS” becomes „Wdrożenie na VPS”: preparation, migrations, deploy and rollback, the nightly
    clean-up, backups, costs and limits. „Uruchomienie lokalne” uses `db:up` / `db:setup`, and „Skrypty” and „CI” are
    updated.

## Implementation Approach

The port goes first, on the database the tests already use; the database itself moves after. Phases 1–3 run against
the local Supabase Postgres (54322) through a direct connection, while PostgREST and the old test reads still run
against the same rows. The tests therefore stay an independent check on the ported code until the code is done.

Phase 4 then moves to our own Postgres: provisioning, edited migrations, roles and the runner. At that point the
schema, privilege and full-suite checks catch any missing grant. Phase 5 adds the hosting files, and phase 6 the docs.

The VPS work in `launch-checklist.md` runs in parallel from day one.

**Value parity comes from Postgres, not from guessing:**
- plain rows go through type converters whose output equals `to_json` for every type in use, checked by a test against
  Postgres's own `to_json`;
- nested results (the embeds) are built in SQL with `json_build_object` / `json_agg`, so their shapes and formats are
  Postgres's JSON exactly, as with PostgREST.

## Critical Implementation Details

- **The in-place edit window.** The migrations may be edited only until the first `db:migrate` against `kp_prod`.
  After it, the additive-only rule is back and the ledger checksum enforces it. Phase 6's CLAUDE.md text says so.
- **One pool per process.** Today's `getDb()` builds a client per call. With a pool that would leak connections, so the
  new `getDb()` is a lazy module singleton, cached on `globalThis` in dev so Vite reloads don't stack pools. Vitest
  closes it in `afterAll`.
- **Secrets never in argv.**
  - systemd expands `$VAR` in `ExecStart`, which would put the token in a process's arguments. The retention and backup
    units therefore call scripts installed from `ops/vps/`, which read the env files themselves.
  - curl gets the S3 credentials through `--config` on stdin, never `--user` on its command line.
  - Passwords go in interactively (`\password`) or through `PGPASSWORD` read with `read -rs`, never in a committed file
    or URL.
- **Coexistence in phases 2–3.**
  - The guards return both `db` (supabase-js) and `pg` (postgres.js).
  - A ported service takes only the postgres.js client and calls only ported services: port the callees in the same
    step, leaves first.
  - At the end of phase 3, `pg` is renamed to `db` everywhere and the supabase path is deleted. The renames are checked
    by `astro check`.

## Phase 1: Baselines and driver foundation

### Overview

Before anything changes, capture what PostgREST produces today. Then add the driver with converters and helpers that
reproduce it, checked by tests.

### Changes Required:

#### 1. Schema and privilege baseline

**File**: `context/changes/own-postgres/baseline/schema.sql`, `context/changes/own-postgres/baseline/privileges.tsv`

**Intent**: The reference that phase 4 compares our own Postgres against.

**Contract**:
- First run `npx supabase db reset` locally (the local DB may be wiped; memory `test-db-and-paid-calls`), so the
  baseline is a fresh apply of all 39 migrations.
- `schema.sql`: `pg_dump --schema-only --no-owner --no-privileges --schema=public`, run inside
  `supabase_db_10x-astro-starter`.
- `privileges.tsv`: one line per object for `service_role`, sorted:
  - DML on each table (`has_table_privilege`);
  - USAGE/SELECT on each sequence;
  - EXECUTE on each function (`has_function_privilege`, with the signature);
  - plus PUBLIC's EXECUTE on every public function.
- No data and no secrets.

#### 2. RPC inventory

**File**: `context/changes/own-postgres/baseline/rpc-inventory.md`

**Intent**: The 52 `.rpc()` call sites with each function's return kind and the argument types that need care. It
decides which helper each call uses.

**Contract**: one row per function:
- name;
- `proretset` and the return type: scalar, `jsonb`, `void`, a table/setof row set, or a single composite;
- the arguments typed `jsonb`, `bigint[]`, `integer[]` or `text[]`;
- the call sites (file:line).

Generated from `pg_proc` plus a grep, and committed.

#### 3. Snapshot tests of the risky reads

**File**: `tests/integration/parity-golden.test.ts` (+ its `__snapshots__/`)

**Intent**: Freeze today's outputs where the port can drift silently. The snapshot file must not change in phases 2–4;
if it does, that is a drift report, not a snapshot update.

**Contract**:
- **Fixture.** It builds one fixed fixture through the existing services: a restaurant, an event with a date and an
  RSVP deadline, rooms and tables, guests with a group and diets, published seating, orders with pieces, RSVP options
  and answers, questions (including an `ignoreDuplicates` insert), a quiz run, staff accounts with a token and a
  session, an event waiter, AI topics with token counts, branding and a venue plan.
- **Reads.** It calls the readers behind the 19 embeds, the bigint cost sum, the date predicates
  (`events/dates.ts`, `privacy/rules.ts`), the `updated_at` cache versions and the seating paging, then snapshots their
  results.
- **Normalisation, after asserting the raw formats.** Ids are mapped to `#1, #2…` in first-seen order. 24-character keys
  become `<key>`. Timestamps become `<ts>`, but only after asserting the PostgREST format
  `/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?\+00:00$/`. Dates and bigints stay as values.
- It creates and releases its own restaurant and event like every integration test (`createTestEvent` /
  `releaseTestEvent`).

#### 4. The driver dependency

**File**: `package.json`, `package-lock.json`

**Intent**: Add `postgres` (postgres.js 3.x, the latest at install time) as a runtime dependency. It has zero
dependencies and is pure JS, so `bundleServerDependencies` puts it into `dist/server` with no native module. Plan
approval covers this new dependency.

**Contract**: After `npm run build`, `dist/server` holds no `.node` file and still no `qrcode`.

#### 5. Client factory with `to_json`-equal converters

**File**: `src/lib/postgres-client.ts` (new). It has no `@/` imports and no non-erasable TypeScript, so the scripts can
import it under `--experimental-strip-types`.

**Intent**: The one place that builds a postgres.js client and defines how values come back.

**Contract**: `createPgClient(url: string, options?: { max?: number }): PgClient`, `type PgClient`.
- **Connection:** `connection: { TimeZone: "UTC", application_name: "kolacja" }`, `max` 10 by default,
  `idle_timeout` 30, `connect_timeout` 10, `onnotice` silenced, `prepare: true` (a direct connection with no pooler).
  `undefined` values throw (the default).
- **Converters, with outputs equal to `to_json`:**
  - `date` (OID 1082): the raw text;
  - `timestamptz` (1184): the to_json form (snippet below);
  - `int8` (20) and `numeric` (1700): `Number`, throwing when `!Number.isSafeInteger` for int8 or `!Number.isFinite` for
    numeric;
  - array types follow their element's converter;
  - `json`/`jsonb` are parsed (the default).
- **Serialising:** strings stay as they are, a `Date` is sent as `toISOString()`.

```ts
// timestamptz text → to_json form: "2026-11-11 12:06:54.197263+00" → "2026-11-11T12:06:54.197263+00:00"
const parseTimestamptz = (s: string) => s.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00");
```

#### 6. SQL helpers

**File**: `src/lib/sql.ts` (new)

**Intent**: Small helpers that cover the PostgREST conveniences the call sites use, so the ported code stays plain SQL.

**Contract**:
- `rpc<T>(db, name, args)`: calls `public.<name>(arg => $n, …)` with named arguments.
  - The name and the argument keys must match `^[a-z_][a-z0-9_]*$` and go in as identifiers.
  - Variants by return kind (from the inventory): `rpcValue` (scalar, `jsonb`, single composite → the value or object),
    `rpcRows` (table/setof → array), `rpcVoid` (→ `null`).
- `json(value)`: marks a `jsonb` argument (wraps `sql.json`). A JS array without it is a Postgres array.
- `one(rows)` throws unless there is exactly 1 row, like `.single()`. `maybeOne(rows)` returns `null` for 0 rows and
  throws for more than 1, like `.maybeSingle()`.
- Errors are the driver's `PostgresError` (`code`, `message`, `detail`, `hint`), thrown as is. "DB errors throw" stays
  the rule.

#### 7. Env and the second client

**File**: `astro.config.mjs` (env schema), `src/lib/db.ts`, `.env` (local, not committed)

**Intent**: Add `DATABASE_URL` (server secret, optional) next to the Supabase variables. Add `getPg()`, a lazy singleton
that returns `null` when the variable is unset, next to the untouched `getDb()`.

**Contract**: Locally, during phases 1–3: `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54322/postgres`.
`tests/integration/helpers.ts` gains `localPg()` with the same localhost-only rule as `localDb()`.

#### 8. Driver tests

**File**: `tests/integration/pg-driver.test.ts` (new)

**Intent**: Prove the converters and pin the write-side behaviour.

**Contract**:
- For every type in use (`bigint`, `bigint[]`, `boolean`, `date`, `double precision`, `integer`, `integer[]`, `jsonb`,
  `smallint`, `text`, `text[]`, `timestamptz` with and without fractions, and `null`), `select v, to_json(v)` gives
  `parsed v` deep-equal to `JSON.parse(to_json)`.
- **Write side:**
  - an `undefined` value throws;
  - a JS number array reaches a `bigint[]` argument;
  - `json([…])` stores a JSON array, not a Postgres array;
  - a unique violation and a `RAISE` carry `code`/`message`/`detail`/`hint`.
- **Temporary parity part:** for three tables (`event`, `guest`, `order_item`), `db.from(t).select("*")` (supabase-js)
  deep-equals `select * from t` (pg). It is deleted in phase 3, together with supabase-js.

### Success Criteria:

#### Automated Verification:

- Baseline files exist: `ls context/changes/own-postgres/baseline/{schema.sql,privileges.tsv,rpc-inventory.md}`
- Snapshot and driver tests pass: `npx vitest run tests/integration/parity-golden.test.ts tests/integration/pg-driver.test.ts`
- Full suite green: `npm test`
- Lint, types and build pass: `npm run lint && npx astro check && npm run build`
- No native module or qrcode in the server bundle: `find dist/server -name '*.node' | wc -l` → 0 and `grep -rl qrcode dist/server` → nothing

#### Manual Verification:

- None (the user approved the dependency with the plan).

---

## Phase 2: Port the app code

### Overview

Every query in `src/` moves to postgres.js, one area at a time, on the same local database. Test files change only the
client argument they pass to a ported service. Their own reads and every assertion stay, so the suite checks the new
code independently.

### Changes Required:

#### 1. Coexistence plumbing

**File**: `src/lib/organizer-api.ts`, `src/lib/panel-api.ts`, `src/lib/waiter-api.ts`, the guest, TV and restaurant
guards (`src/lib/*-api.ts`), `src/middleware.ts` (where it reads the DB)

**Intent**: Each guard returns `pg: PgClient` next to `db`, and pages use `getPg()` where their area is ported.

**Contract**: The `pg` field exists until the end of phase 3. Denials and the null-config behaviour are unchanged.

#### 2. Port by area (leaves first)

**File**: the areas below and their routes and pages. The query counts are from `grep -cE '\.(from|rpc)\("'`.

**Intent**: Rewrite each `.from()` / `.rpc()` call as SQL plus the helpers from phase 1, with the same results.

**Contract**: order of the areas:
a. **Core:** `event.ts` (2), `access/resolve.ts` (4), `client-routes/access.ts` (1), `panel-api.ts` (1),
   `waiter-api.ts` (1), `auth/password.ts` (1), `auth/service.ts` (18), `support/service.ts` (5),
   `platform/service.ts` (6), `team/service.ts` (6).
b. **Events and venue:** `events/service.ts` (7), `modules/service.ts` (4), `branding/service.ts` (15),
   `templates/service.ts` (10), `venue/service.ts` (16), `reset/service.ts` (2), `prints/service.ts` (1).
c. **Guests:** `guests/service.ts` (8), `guest-links/service.ts` (10), `rsvp/service.ts` (11),
   `rsvp/orders-service.ts` (2), `privacy/service.ts` (8), `privacy/export-service.ts` (1).
d. **Seating, TV and waiters:** `seating/service.ts` (20), `tv-spotlight/service.ts` (6),
   `event-waiters/service.ts` (11).
e. **Orders and menu:** `orders/service.ts` (8), `orders/prices-service.ts` (1), `orders/drinks-service.ts` (5),
   `menu/service.ts` (9).
f. **Games:** `guesses/service.ts` (12), `questions/service.ts` (8), `quiz/service.ts` (11), `ai-topics/service.ts` (5).

Translation rules, the same for every area:
- **Filters** (`eq`, `in`, `is`, `lt`, `gt`, …) become parameterised `where` clauses. `.in(col, [])` becomes
  `= any(${[]})`, which also returns no rows.
- **Order, limits, counts and single rows:**
  - `.order` keeps Postgres's default nulls placement, as PostgREST does;
  - `.limit` / `.range` become `limit` / `offset`;
  - `count: "exact", head: true` becomes `count(*)`, a Number through the int8 converter;
  - `.single()` becomes `one()` and `.maybeSingle()` becomes `maybeOne()`;
  - `insert/update/delete … .select()` becomes `returning`.
- **Upserts:** `onConflict` becomes `on conflict (…) do update set …`, and `ignoreDuplicates` becomes
  `on conflict … do nothing returning *` (only the new rows, as today).
- **Embeds** are built in SQL with `json_build_object(...)`, and to-many lists with
  `coalesce(json_agg(... order by …), '[]')`. A to-one embed with no row is `null`. The keys are the same as the
  PostgREST select's aliases, including the `!fkey` hint and the two-level nest.
- **Optional fields:** a field PostgREST dropped because it was `undefined` is left out of the SQL column list. It is
  never turned into `null`.
- **The seating paging** around `max_rows` (`seating/service.ts:434-486`) becomes one query with the same order.
- **Errors:**
  - `drinks-service.ts:12` keeps only `42P01`;
  - `seating/service.ts:127` reads `detail`;
  - every SQLSTATE and RAISE-text check stays.
- **jsonb arguments** (the inventory's list, including `seating/service.ts:514`) go through `json()`.

#### 3. Tests during the port

**File**: the integration tests that call ported services

**Intent**: Pass `localPg()` instead of `localDb()` to ported services. Nothing else changes.

**Contract**: A diff to a test file in this phase touches only the client argument. The `.from`/`.rpc` reads and the
expected values stay.

### Success Criteria:

#### Automated Verification:

- After each area: `npm test` green, with the snapshot file unchanged (`git diff --exit-code tests/integration/__snapshots__`)
- `npm run lint && npx astro check && npm run build`
- No supabase-js call left in the app: `grep -rnE '\.(from|rpc)\("' src --include='*.ts' --include='*.astro' | grep -v '\.test\.ts'` → nothing
- Smoke green against the production preview: `npm run build && npm run preview` then `BASE_URL=http://localhost:4321 RETENTION_TOKEN=<local> npm run smoke`

#### Manual Verification:

- None (smoke and the snapshots cover the HTTP and data surface).

---

## Phase 3: Port the tests and scripts

### Overview

The tests and scripts move to postgres.js with unchanged expectations. Then the supabase-js path is deleted and the
coexistence names collapse back to `db`.

### Changes Required:

#### 1. Test helpers and the integration files

**File**: `tests/integration/helpers.ts`, the 38 integration files with their own reads, `src/lib/orders/drinks-service.test.ts`

**Intent**: The tests' own setup and inspection queries become SQL.

**Contract**:
- `localDb()` returns the pg client, and the pool is closed in `afterAll`.
- An expected value never changes. If a test can only pass with a changed expectation, stop: that is drift in the code,
  so fix the code and note it in the commit.

#### 2. Scripts on postgres.js

**File**: `scripts/lib/platform.mjs`, `scripts/{links,create-event,demo,platform-admin,retention,smoke,load-local}.mjs`, `package.json` scripts

**Intent**: The scripts use the same client factory (`src/lib/postgres-client.ts`, imported under
`--experimental-strip-types` like `create-event.mjs` already does) instead of `/rest/v1`.

**Contract**:
- `readDbEnv` becomes `openDb({ requireLocal })` over `DATABASE_URL`, and `rest()` goes.
- The two `Prefer` upserts become `on conflict`, and the raw DELETE in `load-local.mjs:273` becomes SQL.
- `serverClockSkew` compares `select now()` with the local clock (the HTTP `Date` header goes), and
  `tests/scripts/retention-clock.test.ts` follows.
- Every `npm run` script that imports the client gets `--experimental-strip-types`.
- The "zero dependencies" comments go.

#### 3. Collapse the coexistence

**File**: `src/lib/db.ts`, `src/lib/supabase-client.ts` (deleted), the guards, the services, the pages, `tests/integration/pg-driver.test.ts`

**Intent**: One client again.

**Contract**:
- `getPg` → `getDb`, `PgClient` → `DbClient` (exported from `postgres-client.ts`), the guards' `pg` → `db`.
- The supabase-js parity part of the driver test is deleted; the `to_json` part stays.
- `@supabase/supabase-js` is no longer imported anywhere (it is uninstalled in phase 4).

### Success Criteria:

#### Automated Verification:

- `npm test` green, snapshot file unchanged
- No supabase import: `grep -rn "@supabase" src tests scripts` → only `scripts/local-env.mjs` (removed in phase 4)
- `npm run lint && npx astro check && npm run build`
- Smoke green against the preview (as in phase 2)
- Demo and load run locally:
  - `AI_PROVIDER=mock npm run preview` then `npm run demo -- --reset`;
  - `npm run load:local -- --phones 200 --events 1 --seconds 25`: no 5xx, every poller sees the publish. Record the
    204/200 p50 and p95 against `scale-and-deploy.md`'s 12/31 ms and 15/39 ms.

#### Manual Verification:

- None.

---

## Phase 4: Own Postgres, Supabase removed

### Overview

Our own Postgres replaces the Supabase stack: a provisioning script, migrations without Supabase roles, a migration
runner with a ledger, local Docker and CI as `kp_app`, and the `_local` guard. The schema and privileges are proven
equal to the phase-1 baseline before Supabase is deleted.

### Changes Required:

#### 1. Provisioning

**File**: `db/provision.sql` (new)

**Intent**: One idempotent psql script, run by the superuser for each database. Its header documents the exact
invocation: `psql -v ON_ERROR_STOP=1 -v db=<name> -f db/provision.sql`.

**Contract**:
- **Roles** (created if missing):
  - `kp_owner`: LOGIN, no other attributes;
  - `kp_app`: LOGIN, BYPASSRLS (the 38 RLS tables have no policies);
  - no passwords in the file: they are set locally by `db:setup` and on the VPS with `\password`.
- **Database** (created if missing): `create database :"db" owner kp_owner template template0 locale_provider icu
  icu_locale 'en-US' locale 'C.UTF-8'`, then `alter database … set timezone to 'UTC'`.
- **Inside the database, with `\connect`:**
  - `public` is owned by kp_owner, and `create` on it is revoked from public;
  - the `extensions` schema is owned by kp_owner, with `create extension if not exists pgcrypto with schema extensions`;
  - `usage` on `public` and `extensions` is granted to kp_app;
  - the `kp_meta` schema is owned by kp_owner, with `usage` for kp_app;
  - default privileges for kp_owner in `public`: DML on tables and `usage, select` on sequences to kp_app;
  - a GLOBAL default (`alter default privileges for role kp_owner revoke execute on functions from public`, with no
    `in schema`): a per-schema entry cannot revoke the built-in PUBLIC EXECUTE, so it would be a silent no-op. EXECUTE is
    granted per function by the migrations, as the hard rule says, and the privilege test checks that PUBLIC has none.

#### 2. Migrations moved and edited in place

**File**: `supabase/migrations/*` → `db/migrations/*` (`git mv`, names unchanged)

**Intent**: Plain-PostgreSQL migrations with the same schema.

**Contract**: The only edits are the role names:
- `revoke … from anon, authenticated` and `from public, anon, authenticated` become `from public`;
- `grant … to service_role` becomes `to kp_app`;
- grants to `anon`/`authenticated`, if any, are removed.

No SQL semantics change. Afterwards `grep -nE "anon|authenticated|service_role|supabase" db/migrations` finds nothing.

#### 3. Migration runner and ledger

**File**: `scripts/migrate.mjs`, `scripts/lib/migrations.mjs` (pure parts), `tests/scripts/migrations.test.ts`, `package.json` (`db:migrate`, `db:status`)

**Intent**: Apply pending migrations in name order, safely, run by the user against production.

**Contract**:
- Connects with `MIGRATION_DATABASE_URL` (`kp_owner`).
- Ledger: `kp_meta.migration(version text primary key, name text not null, sha256 text not null, applied_at
  timestamptz not null default now())`, created if missing, `select` granted to kp_app.
- Takes `pg_advisory_lock` for the whole run.
- Refuses:
  - a ledger row whose file is missing;
  - a checksum mismatch;
  - a pending file that sorts before the newest applied one.
- Each pending file runs in its own transaction, together with its ledger insert, and the run stops at the first error.
- Before applying anything it prints `user@host:port/db` and `current_database()`. A database not ending in `_local`
  needs `--remote`.
- `--dry-run` lists what is pending. `db:status` prints applied, pending and mismatched, and exits 1 when out of sync.

#### 4. Local Postgres and setup

**File**: `compose.yaml`, `scripts/db-setup.mjs`, `package.json` (`db:up`, `db:setup`, `db:reset`), `.env` (local)

**Intent**: A plain `postgres:17` that matches production settings, set up with one command.

**Contract**:
- The compose service `db` runs `postgres:17` on host port **55432**, with `POSTGRES_INITDB_ARGS="--locale-provider=icu
  --icu-locale=en-US --locale=C.UTF-8"`, `TZ=UTC`, a named volume and local-only fixed superuser credentials.
- `db:setup` (refuses any target that is not `_local`):
  - runs `db/provision.sql` with `-v db=kp_local` through `docker compose exec -T db psql`;
  - sets the fixed local passwords of `kp_owner`/`kp_app`;
  - runs `db:migrate`.
- `db:reset` drops and recreates `kp_local`, and also refuses anything not `_local`.
- The local `.env` gets `DATABASE_URL=postgres://kp_app:…@127.0.0.1:55432/kp_local` and the matching
  `MIGRATION_DATABASE_URL` as `kp_owner`.

#### 5. The `_local` guard

**File**: `tests/integration/helpers.ts`, a new vitest `globalSetup` file under `tests/setup/`, `vitest.config.ts`, `scripts/lib/platform.mjs`

**Intent**: "Local only" means the connected database's name ends in `_local`, checked after connecting.

**Contract**:
- `globalSetup` connects with `DATABASE_URL` and reads `current_database()`. Its result reaches the tests through
  `provide`/`inject`, and `hasLocalDb` reads it.
- Without `DATABASE_URL`, or when the name doesn't end in `_local`, the DB tests skip with a warning, as today.
- `openDb({ requireLocal: true })` refuses before any write. Smoke, demo and load also keep their localhost `BASE_URL`
  check. `platform:admin` and `retention` need `--remote` for a non-`_local` database. `links` stays read-only and needs
  no flag.

#### 6. Privilege test and the parity check

**File**: `tests/integration/privileges.test.ts` (new); the result of the one-off schema diff recorded in Progress

**Intent**: Prove that `kp_app` can do exactly what `service_role` could, and that the schema is the baseline's.

**Contract**:
- **Privilege test**, as `kp_app`:
  - DML on every public table, and `usage, select` on every sequence;
  - EXECUTE on every function named in `rpc-inventory.md`, and no PUBLIC EXECUTE on any public function;
  - `usage` on `extensions`, so `extensions.gen_random_bytes` works through a key-issuing function;
  - `create table` in `public` fails;
  - `current_setting('TimeZone') = 'UTC'`.
- **One-off check:** `pg_dump --schema-only --no-owner --no-privileges --schema=public` of `kp_local` equals
  `baseline/schema.sql` once normalised. The privilege lines of `kp_app` equal `baseline/privileges.tsv`'s
  `service_role` lines.

#### 7. Remove Supabase

**File**: `package.json`/lock (`@supabase/supabase-js`, `supabase`), `supabase/` (deleted), `scripts/local-env.mjs` and the `env:local` script (deleted), `astro.config.mjs` (`SUPABASE_*` out of the schema), `.gitignore`

**Intent**: Nothing Supabase stays in the repo.

**Contract**: The local stack is stopped first (`npx supabase stop --no-backup`).

#### 8. CI

**File**: `.github/workflows/ci.yml`

**Intent**: The smoke job runs on a Postgres service container.

**Contract**:
- `services.postgres` runs `postgres:17` with the same initdb arguments and health check, mapped to 55432.
- Steps:
  1. `psql` (on the runner) `-v db=kp_local -f db/provision.sql`;
  2. set the local passwords;
  3. `npm run db:migrate`;
  4. `npm run db:status`;
  5. `npm test`;
  6. build;
  7. the throwaway `RETENTION_TOKEN`;
  8. preview and smoke.
- The Supabase steps go. The `ci` job drops the `SUPABASE_*` secrets from its build env.

### Success Criteria:

#### Automated Verification:

- From scratch: `npm run db:up && npm run db:setup`, then `npm run db:status` → 39 applied, 0 pending, 0 mismatched
- Ledger refusals unit-tested: `npx vitest run tests/scripts/migrations.test.ts`
- `npm test` green as `kp_app`, including `privileges.test.ts`, with the snapshot file unchanged
- No Supabase roles in SQL: `grep -rnE "anon|authenticated|service_role" db/` → nothing
- No Supabase in code: `grep -rni supabase src tests scripts package.json .github` → nothing
- `npm run lint && npx astro check && npm run build`; smoke green against the preview
- CI green on the PR to main (both jobs)

#### Manual Verification:

- The one-off schema and privilege diff against `baseline/` is empty (recorded in Progress with the commit)

---

## Phase 5: VPS hosting in the repo

### Overview

Delete the Lambda path. Add the deploy script and the server files the user installs, using the names in
`launch-checklist.md`.

### Changes Required:

#### 1. Remove Lambda

**File**: `scripts/package-lambda.mjs`, `scripts/deploy-aws.mjs`, `scripts/lib/aws-deploy.mjs`, `tests/scripts/aws-deploy.test.ts` (deleted); `package.json` (`package:lambda`, `deploy:aws`); `.gitignore` (`dist-lambda/`, `.env.aws`); the Lambda comments in `src/pages/api/jobs/retention.ts:18-35`, `src/lib/privacy/job.ts:9`, `astro.config.mjs:40-47` and the `RETENTION_TOKEN` schema comment

**Intent**: No Lambda code or wording left in the repo, apart from `context/` history.

**Contract**:
- The retention route's behaviour is unchanged (token in the JSON body, the identical 404, the `dryRun` branch).
- Only its comments now describe the systemd timer POSTing on `127.0.0.1`.

#### 2. Deploy script

**File**: `scripts/deploy-vps.mjs`, `scripts/lib/vps-deploy.mjs` (pure parts), `tests/scripts/vps-deploy.test.ts`, `package.json` (`deploy:vps`), `.gitignore` (`.env.vps`)

**Intent**: One command, run by the user, that ships a release safely.

**Contract**:
- Config comes from `.env.vps`: `VPS_SSH` (the ssh alias), `MIGRATION_DATABASE_URL` (through the tunnel) and an
  optional `VPS_PUBLIC_URL`.
- Steps:
  1. Refuse a dirty tree, or a branch other than `main` without `--allow-branch`.
  2. `npm run build`.
  3. Read the ledger: exit 1 unless every `db/migrations` file is applied with a matching checksum.
  4. `rsync` `dist/` to `/srv/kolacja/releases/<git-sha>/`.
  5. Switch `/srv/kolacja/current` atomically (`ln -sfn` to a temp name, then `mv -T`).
  6. `sudo systemctl restart kolacja.service`.
  7. Health: `curl -fsS http://127.0.0.1:4321/` over ssh.
  8. The retention self-check: `sudo systemctl start kolacja-retention-dryrun.service`, which must succeed. The token
     never leaves the VPS.
  9. If `VPS_PUBLIC_URL` is set, check it answers 200 over https.
  10. Keep the last 5 releases.
- `--rollback` points `current` at the previous release and restarts. `--dry-run` prints the steps and changes nothing
  remote.
- The sudoers rule the user installs allows exactly these `systemctl` commands.

#### 3. Server files

**File**: `ops/vps/` (new):
- `kolacja.service`;
- `kolacja-retention.service`, `kolacja-retention.timer` and `kolacja-retention-dryrun.service`;
- `retention-call.sh`;
- `kolacja-backup.service`, `kolacja-backup.timer` and `backup.sh`;
- `journald@kolacja.conf`;
- `postgresql-kolacja.conf`;
- `Caddyfile.kolacja`;
- `nginx-kolacja.conf`, used only if the read-only check finds nginx;
- `sudoers-kolacja`.

**Intent**: Everything the user installs on the VPS, version-controlled.

**Contract**:
- **`kolacja.service`:**
  - `User=kolacja`, `EnvironmentFile=/etc/kolacja/app.env`, `HOST=127.0.0.1`, `PORT=4321`;
  - `ExecStart=/usr/bin/node /srv/kolacja/current/server/entry.mjs`, `Restart=on-failure`, `LogNamespace=kolacja`;
  - hardening: `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`;
  - `MemoryMax` sized after the load test, starting at 450M.
- **Retention:**
  - the timer runs `OnCalendar=*-*-* 04:15 Europe/Warsaw` with `Persistent=true`;
  - `retention-call.sh run|dry-run` reads `RETENTION_TOKEN` from the env file and POSTs
    `{"job":"guest-data-retention","token":…[, "dryRun":true]}` with `Content-Type: application/json` to
    `http://127.0.0.1:4321/api/jobs/retention`;
  - it exits non-zero unless the answer is 200 with the expected JSON shape;
  - the token goes through stdin to curl, never through argv.
- **Backup:**
  - the timer runs at 04:45 Europe/Warsaw;
  - `backup.sh` (as `postgres`, peer auth) runs `pg_dump -Fc kp_prod | age -r <pubkey from /etc/kolacja/backup.env>`
    into a 0600 file;
  - it keeps 7 local copies and PUTs to `s3://$BACKUP_BUCKET/kp_prod/` with `curl --aws-sigv4
    "aws:amz:eu-central-1:s3"`, credentials through `--config -`;
  - on the first real upload, confirm whether S3 needs an explicit `x-amz-content-sha256` header and set it if so;
  - an upload failure fails the unit and keeps the local copy.
- **`journald@kolacja.conf`:** `MaxRetentionSec=14day`, `SystemMaxUse=200M`.
- **`postgresql-kolacja.conf`:** `listen_addresses='localhost'`, `timezone='UTC'`, `max_connections=30`,
  `shared_buffers=128MB`, `password_encryption=scram-sha-256`.
- **Proxy** (Caddy or the nginx vhost):
  - TLS for the one host, forwarding to `127.0.0.1:4321`;
  - Host, `X-Forwarded-Proto` and `X-Forwarded-Host` are set by the proxy and overwrite the client's;
  - request bodies are capped at 5 MB, so the 4 MB plan image passes;
  - no access log, because URL paths hold keys.

#### 4. Runbook

**File**: `docs/ops/vps.md` (new)

**Intent**: The durable reference behind `launch-checklist.md`.

**Contract**: It covers:
- provisioning;
- the tunnels (55433 → 5432);
- `db:migrate -- --remote`;
- deploy and rollback;
- the logs (`journalctl --namespace=kolacja`);
- rotating `RETENTION_TOKEN`;
- a backup before each event, the restore drill, and the after-restore steps (retention and re-applied erasures);
- the load test with `kp_load_local`.

### Success Criteria:

#### Automated Verification:

- `npx vitest run tests/scripts/vps-deploy.test.ts tests/scripts/migrations.test.ts` green
- `sh -n ops/vps/*.sh` passes; `npm run deploy:vps -- --dry-run` with a sample `.env.vps` prints the steps without ssh
- No Lambda left: `grep -rniE "lambda|deploy:aws|package:lambda|AWS_LWA" src scripts tests package.json .gitignore` → nothing
- `npm test`, `npm run lint && npx astro check && npm run build` green

#### Manual Verification:

- On the VPS (user): `systemd-analyze verify` on the units, `caddy validate` or `nginx -t` passes
- The load test (launch checklist, section 4) meets the target: 1 event, 200 phones, no 5xx, publish seen ≤ 5 s. If not:
  the two levers, re-measure, then ask about a bigger plan

---

## Phase 6: Docs and legal

### Overview

Every doc and both legal drafts describe our own Postgres on the VPS.

### Changes Required:

#### 1. CLAUDE.md

**File**: `CLAUDE.md`

**Intent**: The loaded-every-session rules match the new stack. Keep it under ~20 KB.

**Contract**:
- **Hard rules, "Database and deploy":**
  - a new DB function revokes EXECUTE `from public` and grants it `to kp_app`; a new table enables RLS;
  - migrations live in `db/migrations/` and are applied by `npm run db:migrate` (ledger);
  - an applied migration is never edited;
  - only the user runs `db:migrate -- --remote` and `deploy:vps`;
  - the guards mean a `_local` database name.
- **Commands:** `db:up`, `db:setup`, `db:reset`, `db:migrate`, `db:status` and `deploy:vps` replace `env:local`,
  `package:lambda` and `deploy:aws`.
- **Architecture and Data access:**
  - postgres.js through `src/lib/db.ts` / `postgres-client.ts` / `sql.ts`;
  - values equal `to_json`;
  - errors are `PostgresError` (`code`, `message`, `detail`, `hint`);
  - the server and Postgres run in UTC.
- **Tests, Environment and CI:** `DATABASE_URL` and `MIGRATION_DATABASE_URL`, Node 24 on the VPS, the CI service
  container.

#### 2. Foundation, README and architecture docs

**File**: `context/foundation/tech-stack.md`, `README.md`, `docs/architecture/{scale-and-deploy,scripts,access,privacy,landing-legal}.md`

**Intent**: Describe the VPS deploy, the proxy trust model and backups, and remove the Lambda and Supabase instructions.

**Contract**:
- **`tech-stack.md`:** new section „Wdrożenie i baza (zmiana 2026-11-30)”, in Polish like the file.
- **README:**
  - „Wdrożenie na VPS” replaces „Wdrożenie na AWS” and its subsections, including „Koszty i limity”;
  - „Uruchomienie lokalne” (`db:up`, `db:setup`), „Skrypty” and „CI”.
- **`scale-and-deploy.md`:**
  - Deploy: the VPS;
  - the hosting estimate becomes the VPS sizing plus the load-test result;
  - "After deploy": journalctl and `top` instead of CloudWatch;
  - Deploy order notes: "on an empty database all migrations apply; the data-changing notes concern a database with
    data".
- **`access.md`, „Rendering behind the proxy”:** Node listens only on 127.0.0.1, so the internet reaches it only through
  the proxy, which overwrites the forwarded headers. Other local processes on the shared box can still call it directly
  with their own headers; that changes only the answer they get themselves (nothing stores the request's origin).
- **`privacy.md`:** the timer, the backups and their 14 days, and the after-restore steps.
- **`scripts.md`:** every changed or new script.
- **`landing-legal.md`:** the processors.

#### 3. Legal drafts

**File**: `src/lib/legal/privacy-policy.ts` (PL and EN; backups placeholder at :110, processors at :131-136 and :296-301), `src/lib/legal/paths.ts:9` (`LEGAL_DRAFT_DATE`)

**Intent**: Name the real processors and the backup retention (a hard rule: a change to what data is kept updates both
drafts and bumps the date).

**Contract**:
- **Processors:**
  - the VPS provider (seohost, servers in Poland; the legal name and address stay `[…]`);
  - Amazon Web Services for the encrypted backups in S3, region eu-central-1 (Frankfurt; the contracting entity stays
    `[…]`);
  - Anthropic stays.
- AWS Lambda and Supabase are removed.
- **Backups:** encrypted, kept up to 14 days, plus 7 days on the server.
- **Server logs:** 14 days.
- `LEGAL_DRAFT_DATE` becomes the day of the change.

### Success Criteria:

#### Automated Verification:

- `npm test` (legal and paths tests) green; `npm run lint`; Prettier on the markdown (lint-staged)
- `wc -c CLAUDE.md` < 20 500
- No stale stack words: `grep -rniE "supabase|lambda|service_role|env:local" CLAUDE.md README.md docs/architecture src/lib/legal` → only the allowed archive mentions

#### Manual Verification:

- The user reads the legal diff, which feeds the lawyer points in launch checklist section 14

---

## Testing Strategy

### Unit Tests:

- `postgres-client.ts` converters: the timestamptz regex on fractions, no fractions and non-zero offsets; int8 and
  numeric bounds.
- `sql.ts`: identifier validation, and `one`/`maybeOne` on 0, 1 and 2 rows.
- `scripts/lib/migrations.mjs`: ordering, checksum mismatch, a missing file, a pending file out of order, `--remote`
  gating.
- `scripts/lib/vps-deploy.mjs`: step planning, the release name, rollback target selection, config validation.

### Integration Tests:

- `parity-golden.test.ts`: frozen in phase 1, unchanged until the end.
- `pg-driver.test.ts`: `to_json` parity for every type in use, plus the write-side probes.
- `privileges.test.ts`: kp_app's rights equal service_role's, with nothing extra.
- The existing 44 files, with assertion values unchanged, as `kp_app` on `kp_local` from phase 4.

### Manual Testing Steps:

1. The launch checklist, section 6: http→https, `Astro.url` https on link and QR pages, spoofed forwarded headers
   ignored, cookie flags, foreign-Origin POST refused, 6 MB → 413 and 4 MB plan passes.
2. Section 4: the load test on the real VPS.
3. Section 12: prints (S-24), pub quiz on a TV (S-28), offline on a tablet (S-27), publish → phone ≤ 5 s.
4. Section 11: the restore drill.

## Performance Considerations

- Removing PostgREST removes one HTTP hop per query. The guest's 200 path (about 16 sequential queries) now runs over
  the loopback socket.
- The pool has `max` 10 against `max_connections` 30, leaving room for migrations, backups and psql.
- The unknown is the shared vCPU under 200 pollers (about 80 req/s); the load test decides. Fallbacks, in order:
  1. the two levers (16 → 7 queries on the 200 path);
  2. `MemoryMax` and the pool size tuned from the measurement;
  3. a bigger plan, chosen by the failure type (memory-bound → 1C_4G, CPU-bound → 2C_4G), with the user's yes.

## Migration Notes

- `kp_prod` starts empty and gets all 39 migrations in name order, through the ledger. The data-changing deploy notes
  (export before the retention purge, the guest-erasure backfill, the default restaurant, reset keys, „Wydane”) act on
  existing data and don't apply.
- After the first production `db:migrate` the in-place edit window is closed for good. Every later change is a new
  migration (the checksum ledger refuses edits).
- Rollback:
  - code: `npm run deploy:vps -- --rollback`;
  - schema: migrations are additive, so the previous release runs on the newer schema;
  - data: restore from the backup (`docs/ops/vps.md`).

## References

- Frame: `context/changes/own-postgres/frame.md` (hypothesis table, sources)
- Launch steps and the two decisions: `context/changes/own-postgres/launch-checklist.md`
- Proxy trust: `astro.config.mjs:40-47`, `docs/architecture/access.md` „Rendering behind the proxy”
- Retention route: `src/pages/api/jobs/retention.ts:18-35`
- Scale numbers and levers: `docs/architecture/scale-and-deploy.md:7-11`
- Old deploy (being removed): `scripts/lib/aws-deploy.mjs`, README „Wdrożenie na AWS”

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles. See `references/progress-format.md`.

### Phase 1: Baselines and driver foundation

#### Automated

- [x] 1.1 Baseline files exist (schema.sql, privileges.tsv, rpc-inventory.md) — 808e577
- [x] 1.2 Snapshot and driver tests pass — 808e577
- [x] 1.3 Full suite green — 808e577
- [x] 1.4 Lint, types and build pass — 808e577
- [x] 1.5 No native module or qrcode in the server bundle — 808e577

### Phase 2: Port the app code

#### Automated

- [x] 2.1 After each area: suite green, snapshot file unchanged — 1f66438, d1c8215, eefec1f, 9b23684, c5ded4f, a58082d
- [x] 2.2 Lint, types and build pass — a58082d
- [x] 2.3 No supabase-js call left in the app — a58082d
- [x] 2.4 Smoke green against the production preview — a58082d

### Phase 3: Port the tests and scripts

#### Automated

- [x] 3.1 Suite green, snapshot file unchanged — 5306efb, 8df95d5
- [x] 3.2 No supabase import outside local-env.mjs — 5306efb, 8df95d5
- [x] 3.3 Lint, types and build pass — 5306efb, 8df95d5
- [x] 3.4 Smoke green against the preview — 5306efb, 8df95d5
- [x] 3.5 Demo and load run locally, numbers recorded (2026-11-30, laptop, local Postgres 54322: 1 event, 200 phones +
  TV, 80 req/s, no errors; 204 p50 8.2 / p95 15.6 ms, 200 p50 16.1 / p95 30.6 ms; publish 28 ms; publish → all 201
  clients p50 1.2 s, max 2.5 s) — 8df95d5

### Phase 4: Own Postgres, Supabase removed

#### Automated

- [x] 4.1 From scratch: db:up + db:setup, db:status 39/0/0 — e3bf421
- [x] 4.2 Ledger refusals unit-tested — e3bf421
- [x] 4.3 Suite green as kp_app incl. privileges test, snapshot unchanged — e3bf421
- [x] 4.4 No Supabase roles in SQL — e3bf421
- [x] 4.5 No Supabase in code — e3bf421
- [x] 4.6 Lint, types, build and smoke green — e3bf421
- [x] 4.7 CI green on the PR to main — e3bf421 (PR #5, run 46489963669: ci + smoke)

#### Manual

- [ ] 4.8 Schema and privilege diff against baseline/ is empty (run 2026-12-01 with `node scripts/db-parity-check.mjs`:
  schema equal; privileges equal except 4 trigger functions without EXECUTE for kp_app — trigger functions need no
  EXECUTE for the role that fires them; for the user to confirm)

### Phase 5: VPS hosting in the repo

#### Automated

- [x] 5.1 vps-deploy and migrations tests green — 9b0cf0f
- [x] 5.2 Shell syntax and deploy dry-run pass — 9b0cf0f
- [x] 5.3 No Lambda left — 9b0cf0f
- [x] 5.4 Suite, lint, types and build green — 9b0cf0f

#### Manual

- [ ] 5.5 Units and proxy config validate on the VPS
- [ ] 5.6 Load test meets the target

### Phase 6: Docs and legal

#### Automated

- [x] 6.1 Legal and paths tests, lint and Prettier green — 2c30d99
- [x] 6.2 CLAUDE.md under 20 500 bytes — 2c30d99
- [x] 6.3 No stale stack words outside the allowed archive mentions — 2c30d99

#### Manual

- [ ] 6.4 User reads the legal diff
