# Own Postgres for the M-2 platform — Plan Brief

> Full plan: `context/changes/own-postgres/plan.md`
> Frame brief: `context/changes/own-postgres/frame.md`
> Launch checklist: `context/changes/own-postgres/launch-checklist.md`

## What & Why

> **The actual problem to plan around is**: port the data layer from PostgREST to a direct Postgres driver without
> changing what the code sees (value types, join shapes, error objects), and decide whether the small shared VPS
> carries only Postgres or the whole app. AWS cannot provide the database for $0.

Your answers settled the rest:
- **Approach:** B everywhere, so no supabase-js, no Supabase CLI and no Supabase role names in the SQL.
- **Hosting:** the whole app runs on your small shared seohost VPS (1 vCPU, 1–2 GB), and Lambda is dropped.
- **Load:** one restaurant, with about 1 event at a time.
- **Launch:** next week.

## Starting Point

The app reads and writes through supabase-js → PostgREST: 183 table queries in 33 files and 52 RPCs. The 39 migrations
grant to Supabase's roles. Local dev, the tests and CI run on the Supabase CLI's Docker stack, and the deploy is one Lambda.
The real risk is silent drift (dates, bigints, nested joins, error fields), not the number of call sites. The safety net
is 1664 tests and 894 smoke checks.

## Desired End State

The app runs as one Node process on the VPS behind a TLS reverse proxy, with PostgreSQL 17 on the same box. It talks to
Postgres through postgres.js, and every reader sees the same values and shapes PostgREST gave it. Migrations are applied
by our own runner, which keeps a checksum ledger. The nightly retention job is a systemd timer, and encrypted dumps go to
S3. Nothing in the repo, the tests or CI depends on Supabase.

## Key Decisions Made

| Decision | Choice | Why (1 sentence) | Source |
| --- | --- | --- | --- |
| A vs B | B everywhere | You chose to remove every Supabase piece, knowing the 90–95-file cost. | Frame (user) |
| Topology | Whole app on the VPS, Lambda dropped | This removes the remote-DB latency, the pooler gap, the 6 MB limit and EventBridge. | Plan (user) |
| Driver | postgres.js (`postgres`) | It has zero dependencies, is pure JS and gets bundled into `dist/server`. | Plan (user) |
| Migrations | Edited in place, own runner and ledger | The new database is empty, so all 39 apply. | Plan (user) |
| VPS check | You run the read-only block | It gives the facts (OS, RAM, existing proxy, IPv6) before any change. | Plan |
| Backups | New S3 bucket on `mikusia`, encrypted with age, 14-day lifecycle | It keeps backups off the box, and they expire within the retention story. | Plan (user) |
| Domain | Not yet; the app stays host-agnostic | Astro takes the host from the proxy, so only the proxy names it. | Plan (user) |
| AWS DB | Rejected: no permanent $0 | RDS needs credits or a paid account, and a public IPv4 is extra. | Frame |
| Value parity | Type converters that reproduce `to_json`, checked by a test | It keeps the same strings and numbers without touching call sites. | Plan |
| Helper surface | Plain SQL plus small helpers, no copy of the supabase-js query API; tests ported after the app code | The tests stay an independent check while the app code moves. | Plan |
| Ordering | Port first on Supabase's Postgres, then switch to our own | Every commit stays green against one database. | Plan |
| Local guard | Database name ending in `_local`, read after connecting | It survives SSH tunnels and a production database on `127.0.0.1`. | Plan |
| Reverse proxy | A vhost in an existing nginx/Apache, else Caddy | It doesn't disturb the other sites on the shared box. | Plan |
| Roles | `kp_owner` + `kp_app` (BYPASSRLS) | The app can't change the schema, and RLS without policies still works. | Plan |

**Cost:**
- VPS: the existing plan, so nothing extra.
- S3: a few cents a month (estimate).
- Domain: one registration fee a year, which you pay.
- None of: Lambda, CloudFront or Route 53.

## Scope

**In scope:**
- the data-layer port (app code, tests, scripts);
- the setup script, the migration edits, the runner and its ledger;
- local Docker Postgres and CI;
- `deploy:vps`;
- the `ops/vps/` files (systemd, retention timer, proxy config, backup and restore);
- docs, CLAUDE.md and the legal drafts.

**Out of scope:**
- AWS RDS or Aurora;
- PostgREST in any form;
- query redesign beyond keeping the shapes;
- the deployed Lambda, its Function URL and the old project `eaubtfkoehpekdckhnxf`, which stay untouched;
- buying the domain;
- the two open product decisions, which have their own follow-ups in the launch checklist.

## Architecture / Approach

The browser talks to Caddy (or the existing nginx/Apache), which terminates TLS, sets `X-Forwarded-Proto: https`, sets
`Host` and `X-Forwarded-Host`, and keeps no access log. The proxy forwards to Node on `127.0.0.1:4321`, which runs as a
systemd service from `/srv/kolacja/current`. Node reaches Postgres 17 over localhost as `kp_app`. The migration runner
uses `kp_owner` over an SSH tunnel, run by you. systemd timers POST the retention job and run `pg_dump`, encrypt it with
age and upload to S3.

## Phases at a Glance

| Phase | What it delivers | Key risk |
| --- | --- | --- |
| 1. Baselines and driver foundation | Schema and privilege dump of local Supabase (all 39); snapshot tests of the risky reads; `postgres` with `to_json`-exact type converters; `rpc`/`one`/`maybeOne` helpers; write-side probes | A converter that differs from `to_json` (the 2026-11-29 probe found the raw form `2026-11-11 12:06:54.197263+00` against PostgREST's `…T…+00:00`; bigints come back as strings by default) |
| 2. Port the app code | The app code moves to postgres.js area by area on Supabase's Postgres (port 54322); the guards hand out both clients; test files only swap the client argument | Silent drift in nested-join shapes and error fields |
| 3. Port the tests and scripts | Expected values unchanged; scripts use postgres.js; clock check via `select now()`; supabase-js unused | A rewritten inspection query that no longer checks the same thing |
| 4. Own Postgres, Supabase removed | `db/provision.sql`, `db/migrations/` edited in place, `scripts/migrate.mjs` with ledger `kp_meta.migration`, Docker Compose on 55432, tests and CI as `kp_app`, the `_local` guard, schema and privilege diff, Supabase removed | A missing grant hidden until production |
| 5. VPS hosting in the repo | Lambda files removed; `npm run deploy:vps` (you run it); `ops/vps/` (systemd, retention and backup timers, Caddyfile or nginx vhost, log retention, `backup.sh`, restore runbook) | Proxy headers wrong, so links, cookies or the origin check break |
| 6. Docs and legal | CLAUDE.md, tech-stack.md, README „Wdrożenie”, scale-and-deploy.md, scripts.md, access.md, landing-legal.md, both legal drafts (VPS provider and S3 as processors, 14-day backup retention), `LEGAL_DRAFT_DATE` | Stale Supabase/Lambda wording left behind |

**VPS track (you run every command, in parallel from day 1):**
1. The read-only check.
2. Provisioning: Postgres 17 from the official PostgreSQL apt repository, Node 24, the proxy, the firewall and the service user.
3. The load test, once phase 4 is done.
4. Backups, after I read your AWS plan and you approve the bucket and the key.

**Prerequisites:**
- done 2026-11-30: you approved this plan, including the new `postgres` dependency; one PR `feature/own-postgres` →
  `main` carries M-2 (PR #4) and this change, and you merge it;
- you run the read-only VPS check and `aws login --profile mikusia`.

**Estimated effort:** about 4–6 implementation sessions for phases 1–6, plus your VPS work.

## Open Risks & Assumptions

- The 1-vCPU shared box is unmeasured. If the load test fails, first come the two free query-reduction fixes, then a
  question to you about a bigger plan (that costs money).
- Your AWS account's plan is unknown. On the Free plan the account closes after 6 months unless you upgrade, and the
  backups go with it.
- Silent drift in the ~90–95-file port. The snapshots, the unchanged assertions and the type-converter test are the
  guard against it.
- The domain is on the critical path: no QR cards or links get printed before the final host is live.
- The VPS facts (OS, RAM, existing proxy, IPv6) wait for the read-only block. The plan uses decision rules for them.
- The old Lambda and the old Supabase project stay untouched.

## Success Criteria (Summary)

- A guest, the TV, the organizer and the staff panel behave exactly as they did on Supabase. The full suite, the
  snapshots and the smoke run pass against our own Postgres as `kp_app`.
- The app answers over https on the final domain from the VPS, the nightly retention runs, and a backup restores in a
  drill.
- No Supabase or Lambda remains in the repo, CI or the docs, and the legal drafts name the real processors.
