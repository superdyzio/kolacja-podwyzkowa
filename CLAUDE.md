# Rules for AI

This file provides guidance to AI Agent when working with code in this repository.

## Project rules

- Commit subject format: `[<model>] <message>` (e.g. `[Opus 5.5] feat(<change-id>): <phase title> (p<N>)`). Never add a `Co-Authored-By` trailer.
- Source of truth: `context/foundation/` (`prd-v2.md` — current product, M-2 restaurant platform; `prd.md` — v1, details of the preserved FR-001..FR-020; `roadmap.md`, `tech-stack.md`, `shape-notes.md`; `m2-product-notes.md` holds design notes and loses to `prd-v2.md`). Changes live in `context/changes/<change-id>/`.
- Unattended (overnight) runs follow `context/foundation/overnight-brief.md` and log decisions, added dependencies and blockers in `context/foundation/overnight-log.md`.
- UI language: Polish AND English (i18n). Every user-facing text (pages, errors, API messages, confirms, aria labels) exists in both, through the `{ pl, en }` dictionaries described under "Languages"; never hard-code a UI string in one language only. Polish is the default; the restaurant page starts in English.
- Documentation: what a change does is described in the matching `docs/architecture/<area>.md` (index at the end). This file is loaded into every session: it gets only a new hard rule or a new command, one line each, and stays under ~16 KB.

## Hard rules

Access and isolation:

- Key routes live under `/o/`, `/tv/`, `/g/`, `/r/` (+ `/api/{o,tv,g,r}/`), staff routes under `/panel` / `/api/panel`, the per-event waiter under `/kelner`. Every route re-checks through its guard: API routes start with `organizerApi` / `guestApi` / `restaurantApi` (`src/lib/*-api.ts`), the panel guards of `src/lib/panel-api.ts` or `waiterFloorApi`, then `if (api instanceof Response) return api;`; pages use `accessFor(Astro.locals, role)` or the matching `findPanel*` / `findMemberEvent` / `findFloorEvent` / `findWaiterFloorEvent`.
- Denials are identical for every reason (wrong or revoked key, another role, another tenant, malformed / unknown / out-of-int4 id, a role outside `roles`, a switched-off restaurant, a module that is off on a guest route): the same `NoAccess` 404 page or `{"error":"Brak dostępu"}`. DB errors throw (500), never a 404.
- Event scoping (NFR-012): services take `(db, eventId, …)`, filter every read and write by it, and treat another event's row exactly like an unknown id. The current guest is `api.access.guest.id`; restaurant and event ids come only through the guards — never from the body, query or params.
- The middleware reads `context.url.pathname`, already fully decoded by Astro: never decode it again. Astro pages never `return` from the frontmatter: set `Astro.response.status = 404` and render `<NoAccess />`.
- A session never opens a key route, a key never opens the panel, the waiter cookie and the staff session never open each other's area.

Privacy (GDPR):

- Guest and TV answers never carry organizer-only data (keys, guesses, ranking, drafts, prices) or another guest's data — the only exceptions are the latest published snapshot's names and seats and the guest's own order / RSVP / quiz pieces listed in `docs/architecture/access.md`.
- Diets and diet notes (health data) NEVER reach a guest response (not even the guest's own), the TV, an AI prompt, a log line or the platform admin's support mode (`withoutDiets` / `withoutDietsInResponse`, `src/lib/diets/support.ts`). AI modules never import guest or diet modules.
- Support mode (the platform admin) is read-only and logged: a panel GET that returns keys or other secrets strips them when `api.support` is set, a page with writing islands renders read-only when `panel.support` is set, one guard call per page. `support_log` is append-only: never give it an FK that cascades or nulls.
- White-label: guests, the TV, the tablet, prints and client pages never show the platform's name; `PRODUCT_NAME` appears only on staff pages and `/`.
- A change to what data is kept, who sees it, a cookie or a browser storage key updates both legal drafts (`src/lib/legal/`) and bumps `LEGAL_DRAFT_DATE`; facts the code cannot know stay `[…]` placeholders, never invented.

When adding code:

- A reader that resolves, lists, counts or opens events filters `is_template = false`; a new guard that opens an event by key or id calls `enforceGuestRetention`.
- A new organizer route (`src/pages/api/o/[key]/**`) is listed in `CLIENT_ROUTE_PATTERNS` (`src/lib/client-routes/match.ts`) + `CLIENT_ROUTE_MODULES` (`table.ts`) or in `CLIENT_ONLY_ROUTES` (`match.test.ts` enforces it). A module's route maps its path in `moduleForApiPath`; a module's organizer page checks `access.event.modules` and renders `ModuleOff.astro`.
- New live guest state is a field of `GuestStateDto` folded into the token's HASHED part — never a new token part, never a second poll; the 204 and 200 paths build the version from the same reads. The phone's islands share the one poll (`useGuestState`).
- A new `RestaurantViewDto` field reaches the staff offline copy only through both projections and `isStaffReadout` (make it optional or bump `STAFF_READOUT_VERSION`).
- A new limit goes into the constant AND the DB CHECK; tests read the constant. A new one-time link issuer sets `staff_token.created_by`.
- Never import `src/lib/guest-links/qr.ts` from server code (`dist/server` must not contain `qrcode`).

Database and deploy:

- New table: `enable row level security`, no policies, `revoke all … from anon, authenticated`. New DB function: `set search_path = ''`, `revoke execute … from public, anon, authenticated` AND `grant execute … to service_role`; event functions take `p_event_id` first and lock per event. Extend `src/db/database.types.ts` with every migration.
- DELETE, never `TRUNCATE … RESTART IDENTITY` (snapshot ids must keep growing for the polling tokens).
- A migration reaches the database BEFORE the code that reads it; keep migrations additive. Some migrations change data on deploy — read „Deploy order notes” in `docs/architecture/scale-and-deploy.md` before any deploy.
- Only the user deploys. `npm run smoke`, `npm run demo` and `npm run load:local` refuse a non-local database; never delete data on the hosted database with SQL.
- Zero paid AI calls in tests (`tests/setup/no-ai-network.ts` blocks `api.anthropic.com`); fixtures use `test-key-not-real`, never a real key prefix.

## Commands

- `npm run dev` — start dev server (Node; reads `.env` through Vite)
- `npm run build` — production build (SSR via `@astrojs/node` standalone; every server dependency is bundled into `dist/server`, see `bundleServerDependencies` in `astro.config.mjs`); secrets are never inlined, they are read from the process env at runtime
- `npm run preview` — run the production build on http://localhost:4321 with `.env` loaded (`node --env-file-if-exists=.env … astro preview`; Astro 7 runs it detached when an agent starts it; stop it with `npx astro preview stop`). After changing `.env`, restart the preview (no rebuild needed)
- `npm test` — Vitest unit + integration tests (`vitest run`); `npm run test:watch` for watch mode
- `npm run lint` — ESLint with type-checked rules; `npm run lint:fix` to auto-fix
- `npx astro check` — type check (run `npx astro sync` first after changing the env schema)
- `npm run format` — Prettier (includes prettier-plugin-astro + prettier-plugin-tailwindcss)
- `npm run env:local` — write `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` for the local Supabase into `.env` (keeps the other lines)
- `npm run event:create -- [--restaurant "<name>" | --restaurant-id <id>] [--name "<event name>"]` — create an event (with the starter questions) in the database of `.env` and print its links
- `npm run links` — print every event with its organizer, TV and restaurant links (recovery for a lost link)
- `npm run platform:admin -- <email> [--name "<name>"] [--remote]` — create or find a platform admin and print a one-time `/haslo/<token>` link
- `npm run retention -- [--dry-run] [--restaurant-id <id>] [--limit <n>] [--remote]` — delete guest data past its restaurant's term (manual fallback of the nightly job)
- `npm run package:lambda` — build and verify `dist-lambda/function.zip` (no env files or secrets, native modules only for linux-arm64, < 50 MB, answers HTTP from the unpacked zip)
- `AWS_REGION=<region> npm run deploy:aws [-- --dry-run]` — USER ONLY; config from `.env.aws` (`RETENTION_TOKEN` required); exits 1 when the nightly clean-up's self-check fails
- `npm run smoke` — HTTP smoke of the access matrix against a running preview (`BASE_URL`, local Supabase only, creates its own data, safe to rerun); `RETENTION_TOKEN=<t>` on both the preview and the smoke runs section 46's job branch
- `npm run load:local -- [--phones 200] [--events 1] [--seconds 25] [--keep]` — local load test at full scale (against `AI_PROVIDER=mock npm run preview`)
- `npm run demo -- [--name "<restaurant name>"] [--plan <image>] [--venue <json>] [--menu <csv>] [--reset]` — prepare the local demo restaurant for `docs/scenariusz-pokazu.md` (against `AI_PROVIDER=mock npm run preview`)

Flags, outputs and what each smoke section checks: `docs/architecture/scripts.md` (update it with the script).

Pre-commit hooks: husky + lint-staged runs `eslint --fix` on `*.{ts,tsx,astro}` and `prettier --write` on `*.{json,css,md}`.

## Architecture

**Astro 7 SSR app** with React 19 islands, Tailwind 4, Supabase (Postgres only) and shadcn/ui components. Runs as a Node standalone server (`@astrojs/node`), deployed to AWS Lambda.

- Full SSR (`output: "server"`); API routes export `const prerender = false`. Behind the Lambda Function URL Astro trusts `X-Forwarded-Proto: https`, so `Astro.url` is the public https URL and Astro's origin check works (`docs/architecture/access.md`).

### Languages (i18n)

- `src/lib/i18n/` (pure): `Locale` = `"pl" | "en"`, `defineMessages(pl, en)` → `(locale = "pl") => dictionary` (`en` is type-checked against the shape of `pl`, entries may be functions), `pluralPl` / `pluralEn` (`plural.ts`), `resolveLocale`, `localeCookieName`, `defaultLocaleFor`.
- The middleware sets `locals.locale` for EVERY request (pages and API): the cookie of the path's area — `kp-lang-r` for `/r/` and `/api/r/`, `kp-lang` for everything else, so the organizer's choice never flips the restaurant's tablet — else the default by path prefix (`/r/` → `en`, the rest → `pl`). Never by the key: denials stay identical for every reason (the 404 rewrite keeps the original path's locale). A page GET with `?lang=pl|en` sets that cookie (1 year = `LOCALE_COOKIE_MAX_AGE_SECONDS`, HttpOnly, SameSite=Lax) and 303-redirects to the address without it, always a same-origin path (`localeSwitchTarget` collapses leading slashes and backslashes: `//evil.com/?lang=pl` → `/evil.com/`).
- `Layout.astro` renders `<html lang>` and the PL/EN switch (`LanguageSwitch.astro`, query-only links `?lang=en`, so a page never echoes its own path); `languageSwitch={false}` on the TV and the print sheet.
- Texts live per domain in `src/lib/<domain>/messages.ts` (`xxxMessages = defineMessages({…}, {…})`); pure text builders take a trailing `locale: Locale = "pl"`. Islands get a required `locale` prop from the page (`Astro.locals.locale`) and pass it down; API routes answer in `locals.locale` (`readJsonBody(request, schema, locals.locale)`, `httpMessages`, `noAccessMessages`, `networkFailure(locale)` / `toFailure(data, locale)` in islands).
- Not translated: DB content (event, guest, room, table and dish names, notes, the questions incl. the starter base), URL slugs, money format (`formatAmount` „1 499,99 zł” in both). AI topics are generated in the requester's language.

### Access model

Three independent kinds of access: link keys for one event (below), staff accounts with a session cookie for the restaurant panel (staff-accounts, after this list) and the per-event waiter's own cookie for one event's floor (event-waiter-access, under „The floor”). A session never opens a key route, a key never opens the panel, and neither cookie ever opens the other's area.

Identity is an unguessable key in the URL path (PRD Access Control, NFR-009): organizer `/o/<key>`, TV `/tv/<key>` (read-only), guest `/g/<key>` (personal link, S-05), restaurant `/r/<key>` (read-only, restaurant-orders). Keys: 18 random bytes, base64url, 24 chars, unique across ALL events (multi-tenant-events): a key resolves to exactly one event, and `access.event.id` is the only event a route may read or write (NFR-012).

### Data access

- The browser never talks to Supabase. All DB access is server-side with the service-role key.
- `src/lib/db.ts` — `getDb()`: the only reader of `astro:env/server` (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`); returns `null` when not configured.
- `src/lib/supabase-client.ts` — `createServiceClient(url, key)` and the `DbClient` type. Business logic takes a `DbClient` parameter and must not import `astro:*`, so Vitest can test it against the local DB.
- API routes: `organizerApi(locals)` (`src/lib/organizer-api.ts`) does the organizer re-check and returns the DB client; `src/lib/http.ts` has `jsonResponse`, `jsonError`, `readJsonBody` (zod, 400 "Nieprawidłowe dane."; bodies over 1 MiB → 413 without buffering them), `readBodyBytes` (raw upload with a byte cap), `parseId`. Islands share API failure parsing via `src/components/hooks/api-failure.ts`. Validate with `import { z } from "astro/zod"` (zod ships with Astro; no separate dependency).
- New DB functions: `set search_path = ''`, `revoke execute … from public, anon, authenticated` (Supabase grants EXECUTE to them by default) and an explicit `grant execute … to service_role` (do not rely on the default privileges; review-fixes added the missing grants of the M-2 functions).
- Supabase errors always throw; `null`/empty results mean "not found".
- `src/db/database.types.ts` — hand-written `Database` type (generated-types shape); extend it with every migration.

### Key conventions

- **Path alias**: `@/*` maps to `./src/*` (tsconfig paths; mirrored in `vitest.config.ts`).
- **Astro components** for static content/layout; **React components** only when interactivity is needed.
- **Tailwind class merging**: use the `cn()` helper from `@/lib/utils` (clsx + tailwind-merge) for conditional/merged class names. Do not concatenate class strings manually.
- **shadcn/ui**: components live in `src/components/ui/`, "new-york" style variant. Install new ones with `npx shadcn@latest add [name]`.
- **API routes**: use uppercase `GET`, `POST` exports; validate input with zod.
- **Supabase migrations**: `supabase/migrations/` using naming format `YYYYMMDDHHmmss_short_description.sql`. Every new table: `enable row level security`, no policies for `anon`/`authenticated`, and `revoke all on table ... from anon, authenticated` (Supabase grants them by default).
- **React**: no Next.js directives ("use client" etc.). Extract hooks to `src/components/hooks/`.
- **Services/helpers** go in `src/lib/` (or `src/lib/services/` for extracted business logic).
- **Shared types** (entities, DTOs) go in `src/types.ts`.

### Tests

- Unit tests next to the code: `src/**/*.test.ts`.
- DB integration tests: `tests/integration/*.test.ts`, wrapped in `describe.skipIf(!hasLocalDb)` from `tests/integration/helpers.ts`. They run only when `SUPABASE_URL` points at `127.0.0.1`/`localhost`. Files run sequentially (`fileParallelism: false`).
- Integration tests never use an existing event: each file creates its own restaurant + event in `beforeAll` (`createTestEvent(db, label)` in `tests/integration/helpers.ts`) and deletes both in `afterAll` (`releaseTestEvent`); helpers take the event id. `isolation.test.ts` proves two events cannot reach each other's rows through any service or DB function.
- HTTP-level behaviour (status codes, headers, page bodies) is checked by `npm run smoke` against the production preview.

### Environment

- Node.js v22.14.0 locally and in CI (see `.nvmrc`); Lambda runs `nodejs24.x`
- Env vars: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, for AI topics `AI_PROVIDER` (`mock` default | `anthropic`), `ANTHROPIC_API_KEY`, `AI_MODEL` (default `claude-haiku-5-5`), and `RETENTION_TOKEN` (the daily guest data clean-up's secret, ≥ 32 characters, e.g. `openssl rand -hex 32`; optional locally — unset = `/api/jobs/retention` answers 404 —, REQUIRED in `.env.aws` for a deploy) — all server-only secrets in the `astro.config.mjs` env schema (after changing it: `npx astro sync`). Locally: `npm run env:local` writes the `SUPABASE_*` lines of `.env` (gitignored, the only env file; a leftover `.dev.vars` from the Cloudflare days is unused) and keeps the other lines. Dev, tests and the smoke run on the mock AI provider.
- Local Supabase (Docker), database + REST + gateway only: `npx supabase start -x gotrue,realtime,storage-api,imgproxy,studio,postgres-meta,mailpit,edge-runtime,logflare,vector,supavisor`, then `npx supabase migration up`. `supabase status` prints no API keys in this mode, which is why `env:local` exists.
- Deploy: one AWS Lambda (arm64, `nodejs24.x`, 30 s) behind a Function URL + a hosted Supabase Free project, free tier only; payloads ≤ 6 MB (plan image ≤ 4 MB), `/var/task` read-only. Details: `docs/architecture/scale-and-deploy.md`, README „Wdrożenie na AWS”.

## CI

GitHub Actions workflow (`.github/workflows/ci.yml`) on every push and PR to `main`:

- `ci` — lint, `astro check`, `npm test` (DB integration tests skip) and build. Optional repository secrets `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`.
- `smoke` — local Supabase (CLI from devDependencies), `npm run env:local`, `npm test` with DB tests, build, a throwaway `RETENTION_TOKEN` (`openssl rand -hex 32` into `$GITHUB_ENV`, not a repository secret) for both the production preview and `npm run smoke` (it creates its own events in that database; section 46 runs its token branch instead of SKIP).
- No deploy job and no AWS credentials in CI: deploys are run by the user (`npm run deploy:aws`).

## Reference docs

Read the doc of the area before changing it; the code wins where they disagree (then fix the doc).

| Area                                                                                                          | Doc                                     |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Link keys, guards, what each key may see, rendering behind the proxy                                          | `docs/architecture/access.md`           |
| Staff accounts, platform panel, team, the floor and per-event waiters, admin support mode, who leads an event | `docs/architecture/staff-panel.md`      |
| Restaurants and events, venue templates, branding, modules, event scoping, reset                              | `docs/architecture/events.md`           |
| Guests, groups, import and diets, RSVP, guest links and the guest's phone                                     | `docs/architecture/guests.md`           |
| Retention, export, privacy notice, guest erasure                                                              | `docs/architecture/privacy.md`          |
| Menu catalog, orders, delivered pieces, bill drinks                                                           | `docs/architecture/orders.md`           |
| Venue plan, seating, draw and restore, venue drawing, map search, room prints                                 | `docs/architecture/venue-seating.md`    |
| TV rooms and the TV spotlight                                                                                 | `docs/architecture/tv.md`               |
| Guesses and ranking, questions, AI topics, pub quiz                                                           | `docs/architecture/games.md`            |
| Organizer and staff offline readouts, the service worker                                                      | `docs/architecture/offline.md`          |
| Product page and legal drafts                                                                                 | `docs/architecture/landing-legal.md`    |
| Scale limits and measurements, deploy and deploy order notes                                                  | `docs/architecture/scale-and-deploy.md` |
| Every npm script in full (smoke sections, demo data, deploy steps)                                            | `docs/architecture/scripts.md`          |
