# Implementation notes: own-postgres, phases 1–4

Decisions, deviations and open points from the implementation run (2026-11-30 / 2026-12-01). Progress, commit SHAs and
the recorded numbers live in `plan.md` („Progress”); this file holds what the plan did not say.

## Deviations from the plan (accepted)

- **Driver.** `postgres` (postgres.js) 3.4.10 is the only new dependency, as the plan named it. Its converters equal
  Postgres's `to_json` (`src/lib/postgres-client.ts`, checked type by type in `tests/integration/pg-driver.test.ts`).
- **The 22 PostgREST probes.** They called the database as Supabase's browser roles (`anon`, `authenticated`), which
  no longer exist. Their guarantee moved into `tests/integration/privileges.test.ts`:
  - PUBLIC and every role other than `kp_owner` / `kp_app` reach no table, column, sequence or function;
  - every table the probes named has RLS on and no policies;
  - every function they named is executable by `kp_app` only.

  The lists are three `test.each` blocks, each name tagged with the probe file it came from. `venue-schema.test.ts` and
  `guest-schema.test.ts` held only probes and were deleted.

- **4.8 parity.** The schema equals `baseline/schema.sql`. The privileges equal `baseline/privileges.tsv`, except EXECUTE
  on four trigger functions: `check_seat_in_range`, `dissolve_undersized_guest_group`, `order_item_fit_pieces` and
  `unseat_beyond_seat_count`.
  - `service_role` had EXECUTE on them through Supabase's defaults; `kp_app` has none.
  - A trigger function needs no EXECUTE for the role whose write fires it, so nothing changes at runtime.
  - `scripts/db-parity-check.mjs` prints these four lines as accepted and exits 0. Any other difference fails it.
- **`readSnapshot` order** (`src/lib/seating/service.ts`). The reads now have an explicit `order by`. Before, the row
  order followed the query plan, and two reads of the same snapshot could differ. This was the isolation-test flake
  of area c.
- **Drinks, missing table.** `getDrinkItems` treats only `42P01` (undefined table) as "the migration has not run", not
  PostgREST's `PGRST205`. Its unit test follows.
- **CLAUDE.md before phase 6.** Only the lines that named removed things (`env:local`, `supabase-client.ts`,
  `SUPABASE_*`, Supabase role grants, the 54322 database) were changed; the full pass is phase 6. It is 20 060 bytes.
- **Migration comment.** `20261109140000_staff_accounts.sql` now says "App processes share no memory", where it said
  "Lambda instances". It is a comment-only edit of an applied migration. It is safe only because `kp_prod` does not
  exist yet: the hosted Supabase database is an archive that never gets these migrations. It must not happen again
  after the first `kp_prod` migrate.
- **Supabase CLI link state.** The untracked `supabase/.temp` and `supabase/.branches` held the archive project's link.
  They were moved, not deleted, to `~/repos/kolacja-podwyzkowa-supabase-cli-backup/`. Removing that folder is the
  user's call.

## Checked during the run

- **A database error cannot leak row data into a log.** A PostgresError's `detail` carries the failing row ("Failing
  row contains (…)"); its `message` and `stack` do not (checked with a CHECK violation on a temp table). Each logging
  path:
  - Astro and `@astrojs/node` log a failed request's `err.stack` only (`astro-middleware.js`, `serve-app.js`);
  - the four `console.error` calls in `src/lib` (`event.ts`, `templates/service.ts`, `reset/service.ts`,
    `privacy/service.ts`) log errors that the services rebuilt from the message only;
  - `seating/service.ts` reads `detail` only to test for a column name, and never logs it.

  Rule kept: never pass a raw DB error to `console.*` or as an Error `cause`.

## Open points (for phases 5–6 or the user)

- **`db:migrate` prints `detail`.** On a failed migration it prints the PostgresError's `detail` to the terminal
  (`scripts/migrate.mjs`). On a data CHECK that can be a guest row, diet columns included. That is fine in the user's
  own terminal. Phase 5's `deploy:vps` must not write migrate output to a persistent log, or must drop the line.
- **Default database grants.** `kp_local` (and so `kp_prod`, from the same `provision.sql`) keeps Postgres's default
  CONNECT and TEMP for PUBLIC on the database, and USAGE on schema `public`. No object in `public` is reachable by
  PUBLIC (the privilege test proves it). Revoking these in `provision.sql` is a small hardening step for phase 5.
- **`event:create` has no `--remote` gate.** It writes to whatever database `DATABASE_URL` names. `retention` and
  `platform:admin` need `--remote` for a database not named `*_local`; this one does not, as before.
- **Docs are stale until phase 6.** README and `docs/architecture/scripts.md` still describe `supabase start`,
  `env:local` and the old host rule.
- **The Lambda scripts still exist** until phase 5 deletes them: `deploy:aws`, `package:lambda` and
  `scripts/lib/aws-deploy.mjs`. `deploy:aws` would update the live Lambda in place with code that has no database
  there. Do not run it.
