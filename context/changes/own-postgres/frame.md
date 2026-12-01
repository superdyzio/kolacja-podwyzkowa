# Frame Brief: own Postgres for the M-2 platform (no Supabase)

> Framing step before /10x-plan. This document captures what is *actually*
> at issue, separated from what was initially assumed.

## Reported Observation

The M-2 platform has to go live for the restaurant, and its database cannot be a Supabase project. It must be our own
Postgres, either on the user's seohost VPS or on AWS free-tier services only. The old project `eaubtfkoehpekdckhnxf`
is the dinner's archive and is never touched. Supabase is wired in at:

- the data layer: supabase-js → PostgREST, with 183 `.from()` calls in 33 files and 52 RPCs (`src/lib/supabase-client.ts`, `src/lib/db.ts`);
- the 39 migrations: Supabase roles and the `extensions` schema;
- the zero-dependency scripts, which call `/rest/v1` with `fetch`;
- local dev, the integration tests and CI, which run on the Supabase CLI's Docker stack;
- the legal drafts, which name Supabase as a processor (`src/lib/legal/privacy-policy.ts:132`).

## Initial Framing (preserved)

- **User's stated cause or approach**: compare A, keeping supabase-js and running Postgres + PostgREST ourselves,
  against B, replacing supabase-js with a direct Postgres driver. Compare the VPS as database only (Lambda connects over
  the internet) against the whole app on the VPS, which would replace `deploy:aws`, the 6 MB payload limit and the
  EventBridge retention job. For AWS, check the account's free tier and how long RDS stays free, Lambda → RDS without a
  paid NAT, connection limits and backups.
- **User's proposed direction**: frame and plan, recommend one option, then an ordered launch checklist. The checklist
  starts with "the 22 M-2 migrations in name order, before the code" and the „Deploy order notes”.
- **Pre-dispatch narrowing (Step 1.5)**:
  - "No Supabase" applies everywhere.
  - The VPS is small and shared.
  - Read-only AWS checks are allowed. They are blocked for now because the `mikusia` CLI session expired.
  - The old Lambda `kolacja-podwyzkowa` and its Function URL may be reused.
- **Post-investigation narrowing (Step 4, re-asked unbundled with the cost visible)**:
  - The Supabase CLI/Docker stack, the npm clients (supabase-js and `@supabase/postgrest-js`) and the role names in SQL
    all go.
  - Load: one restaurant, about 1 event at a time.
  - Live: next week.
  - VPS: 1 vCPU, 1–2 GB, with other sites on it.

## Dimension Map

1. **Data access layer** (A vs B) ← initial framing. Assumes the choice is open and that the two differ mainly in effort.
2. **AWS free-tier eligibility for a database.** Assumes RDS (or another AWS Postgres) can stay at $0.
3. **Hosting topology on the small VPS.** Database only, with Lambda over the internet, vs the whole app on the box.
4. **Supabase-only SQL and tooling.** Assumes the 39 migrations and the dev/CI stack port to plain PostgreSQL 17 as they are.
5. **Launch-sequence premises.** "22 migrations", the data-changing deploy notes, and the domain on the chosen hosting.

## Hypothesis Investigation

| Hypothesis | Evidence | Verdict |
| --- | --- | --- |
| D1: A and B differ mostly in effort, and the choice is open | A is cheap. supabase-js hands `from`/`rpc` to `@supabase/postgrest-js` (`node_modules/@supabase/supabase-js/dist/index.mjs:680,705`), so A means swapping the client factory and running a PostgREST process, which also acts as the connection pooler. B touches about 90–95 files (src ≈ 38, scripts ≈ 13, tests ≈ 42) and changes behaviour silently, because `src/db/database.types.ts` is hand-written and the compiler cannot help. The changes are: `date` → JS `Date` breaks the string comparisons in `src/lib/events/dates.ts:54-60` and `src/lib/privacy/rules.ts:52`; int8 → string breaks `ai-topics/service.ts:230` → `cost.ts:50` (string concatenation), 7 bigint RPCs and 5 head counts; 19 embedded joins need rewriting, including the `!fkey` hint (`auth/service.ts:124`), a two-level nest (`access/resolve.ts:173`) and a one-to-many array (`orders/service.ts:42`); the error contract changes (`PGRST205` in `orders/drinks-service.ts:12`, `error.details` in `seating/service.ts:127`, 20 SQLSTATE checks, 34 matches on RAISE text); the `ignoreDuplicates` upsert returns only the new rows (`questions/service.ts:132,194`); `Date.parse(updated_at)` is used as a cache version (`branding/service.ts:34`, `venue/service.ts:140,216`, `seating/service.ts:360`); the scripts lose their zero-dependency property and the `Date`-header clock check (`scripts/lib/platform.mjs:311,340`). | STRONG on effort. **Closed by the user: B**, with the cost visible |
| D2: AWS can host the database at $0 | **Legacy accounts** (created before 2025-07-15): the 12 free months of RDS ended by 2026-07-14 at the latest. **Newer accounts**: RDS is paid from credits ($100, plus up to $100 more), and the Free plan ends after 6 months or when the credits run out; the account then closes unless upgraded (aws.amazon.com/rds/free; AWS billing docs, „free-tier-plans”). **Public IPv4 on RDS or a NAT instance**: $0.005/h, about $3.65 a month, outside any allowance. **Aurora DSQL**: has no PL/pgSQL and no triggers, so the 52 functions rule it out. **Networking is solvable for free**: Lambda in a dual-stack VPC with an egress-only IGW, and `api.anthropic.com` answers on IPv6 (`2607:6bc0::10`; `curl -6` got a 401). Unconfirmed: Function URLs keep working in a VPC, and Node falls back to IPv6 on Lambda. **The account's actual plan was not read** because the CLI session expired. | STRONG: no permanent $0 Postgres on AWS on either plan. How long credits last is pending the account check |
| D3: The real open question is which work the 1-vCPU shared VPS carries | **Database only:** the round trip Frankfurt ↔ Warsaw is 15–22 ms (WonderNetwork, Nov 2026), and the guest's 200 path runs about 16 queries in sequence (`docs/architecture/scale-and-deploy.md:7`), so about 0.3 s per answer. Every Lambda instance holds its own connection, and B removes PostgREST, the pooler. Postgres must listen on the internet, because Lambda has no fixed egress IP. Lambda requests: one event ≈ 870k requests an evening (`scale-and-deploy.md:8`) against 1M free a month, so it is $0 only for about one event a month (estimate). **Whole app:** at 1 event (about 80 req/s) one Node process measured p95 31–39 ms on a laptop, and the single process was the bottleneck only at 3 events (p95 4.2 s, `scale-and-deploy.md:7`). On 1 vCPU shared with other sites this is **unmeasured**. It removes the Function URL, LWA, EventBridge and the 6 MB limit (`scripts/lib/aws-deploy.mjs:11-52,186-195,303`). It needs a reverse proxy that forwards Host and `X-Forwarded-Proto` (`astro.config.mjs:40-47` trusts any `X-Forwarded-Host`, and only `https` for proto), a body limit of at least 4 MB (`src/lib/venue/image.ts:12-15`), and a cron job that POSTs JSON to `/api/jobs/retention` (`src/pages/api/jobs/retention.ts:18-35`). It also inverts the local-only guards: the production DB at `127.0.0.1` looks local (`tests/integration/helpers.ts:7`, `scripts/lib/platform.mjs:12-37`). | STRONG: this is the decision that remains |
| D4: The migrations and tooling port to plain PostgreSQL as they are | **Roles:** 35 of 39 migrations name Supabase roles (130 revokes, 87 grants to `service_role`), so the first `revoke … from anon` fails on plain Postgres. **pgcrypto:** `create extension pgcrypto with schema extensions` (`20261027040000_guest_links.sql:15`) needs that schema, and `extensions.gen_random_bytes` is used 11 times. **Row-level security:** 38 tables have RLS on and no policies, so the app's role must own them or have BYPASSRLS. **Absent:** `auth.*`, `pg_cron`, `pg_net`, `security definer`. **Ledger:** migrations are applied by `supabase start` / `db push`, and the repo has no migration ledger of its own. **CI:** `.github/workflows/ci.yml:40,59` starts the Supabase CLI. | STRONG (false as stated): porting work needed in every option |
| D5: The launch starts from 22 migrations and the deploy order notes | The new DB is empty, so all **39** migrations apply. The 22 assumed the old project, which already had v1's 17. The deploy notes (export before the purge, the guest-erasure backfill, the default restaurant) act on existing data, and there is none. The 39 still do not run on plain Postgres as written (D4). **Domain on Lambda:** needs CloudFront with a static `X-Forwarded-Host` origin header (`AllViewerExceptHostHeader`), an ACM certificate in us-east-1, and an ALIAS or a redirect to www for the apex at a Polish registrar. Route 53 costs $0.50 a month. CloudFront's PAYG always-free tier is 10M requests a month. **Domain on the VPS:** the proxy terminates TLS itself. | STRONG for the migration count. Domain effort depends on D3 |

## Narrowing Signals

- All Supabase pieces go, with the 90–95-file price shown: D1 is resolved to B. The work in B is keeping behaviour the
  same (value types, join shapes, error objects), not the number of call sites.
- One restaurant, about 1 event at a time: NFR-015's 3 × 200 phones is not the launch sizing. The measured single-process
  bottleneck (3 events) no longer rules out the whole app on the VPS. The 1 vCPU box shared with other sites is
  unmeasured.
- Live next week: the existing safety net carries the port. That is 1664 tests and 894 smoke checks (`m2-review.md`,
  „Weryfikacja końcowa”). There is no time to redesign queries.
- The old Lambda and URL may be reused, so the QR-card constraint no longer limits the topology.
- Research shows no permanent $0 Postgres on AWS. The AWS database branch drops out. Lambda as compute stays a D3
  question.

## Cross-System Convention

Small Node apps usually run the app and Postgres together on one VPS behind Caddy or nginx. Serverless with a remote
Postgres usually needs a pooler or an HTTP data API (PgBouncer, RDS Proxy, Data API), and in this app that role was
PostgREST's. B removes it, which counts against "database-only VPS + Lambda". The project's earlier hosting decision
(Cloudflare → Lambda, `tech-stack.md`, 2026-10-30) was driven by the same "free tier only" rule. There is no
`context/foundation/lessons.md`.

## Reframed Problem Statement

> **The actual problem to plan around is**: port the data layer from PostgREST to a direct Postgres driver without
> changing what the code sees (value types, join shapes, error objects), and decide whether the small shared VPS
> carries only Postgres or the whole app. AWS cannot provide the database for $0.

The A/B comparison is settled by the user's scope. The AWS-RDS branch fails on cost, whatever the networking, so the
real choice is between the two VPS topologies. The data-layer port is the riskiest work, because its failures are
silent (dates, bigints, joins) rather than compile errors. The launch premise also shifts: an empty database receives all
39 migrations, and they must first become runnable on plain Postgres.

## Confidence

**HIGH** for the reframe: strong evidence on D1, D2, D4 and D5, plus decisive user answers. Open inputs that /10x-plan
must close or carry as risks:

- The AWS account's plan: run `! aws login --profile mikusia`, then `aws freetier get-account-plan-state`.
- The VPS's exact plan, free RAM, OS, whether it has IPv6 and a firewall, and which other sites run on it.
- How much load 1 shared vCPU takes.
- Unconfirmed research items: `max_connections` ≈ 85 on db.t4g.micro (estimate), Function URLs in a VPC, and
  seohost backups (a paid add-on).

## What Changes for /10x-plan

1. The plan is not an A-vs-B comparison. It plans B as a behaviour-preserving port and keeps the existing suite as the
   proof, and it compares two topologies: Lambda + Postgres on the VPS, and the whole app on the VPS. AWS RDS appears
   only as a priced alternative.
2. The plan also has to decide:
   - how the 39 migrations run on plain Postgres, and who applies them (a ledger);
   - the new local/CI Postgres;
   - a "local only" guard that survives a production database on `127.0.0.1`;
   - backups;
   - the legal processor list.
3. The launch checklist starts from an empty database: all 39 migrations, no data-changing deploy notes.

## References

- Source files: `src/lib/supabase-client.ts:1-12`, `src/lib/db.ts:1-10`, `astro.config.mjs:40-52`,
  `scripts/lib/platform.mjs:12-67`, `scripts/lib/aws-deploy.mjs:11-52,124-161,186-195`,
  `tests/integration/helpers.ts:7-37`, `supabase/config.toml:13-36`, `.github/workflows/ci.yml`,
  `docs/architecture/scale-and-deploy.md`, `src/lib/legal/privacy-policy.ts:110,131-136`
- Investigation: three sub-agents (PostgREST coupling inventory; Supabase SQL and hosting coupling; AWS free tier, VPS
  and latency facts with sources), 2026-11-28.
