// Restaurants and events straight in Postgres (postgres.js over DATABASE_URL, the app's own client factory), shared by
// `npm run event:create`, `npm run links`, the smoke test and the demo. Until the restaurant panel (S-11) nothing in
// the app created events: these scripts insert the same rows the server's src/lib/event.ts does (the event's link keys
// come from column defaults in the database). The scripts run under `node --experimental-strip-types`, so they import
// src/lib/postgres-client.ts and src/lib/sql.ts as they are.
//
// Errors throw PlatformError with a Polish message (the database's message only, never its `detail`, which can carry
// a row with its keys); the scripts print it and exit. DATABASE_URL holds the password: only its host is printed.

import { createHash, randomBytes } from "node:crypto";
import { URL } from "node:url";
import { createPgClient } from "../../src/lib/postgres-client.ts";
import { errorMessage, maybeOne, one, rpcRows, rpcValue, sqlState } from "../../src/lib/sql.ts";
import { isLocalDatabaseName, LOCAL_DATABASE_SUFFIX } from "./migrations.mjs";

const FOREIGN_KEY_VIOLATION = "23503";

export class PlatformError extends Error {}

// A postgres.js pool on DATABASE_URL (`--env-file-if-exists=.env` in package.json): returns { db, host, database,
// local } — `db` is the client every function below takes; close it with `await db.end()` at the end of the script.
// It connects at once and reads current_database(): `local` = that name ends in _local (isLocalDatabaseName, the rule
// of db:migrate too). The name comes from the server, never from the host, so a production database reached through an
// SSH tunnel on 127.0.0.1 is not local. `requireLocal`: refuse anything but a local database before any other query
// (smoke, demo and load write test data and must never reach another database, whatever .env says); the scripts
// with --remote (platform:admin, retention) check `local` themselves before they write. On a refusal or a failed
// connection the pool is ended here, so the caller has nothing to close.
export async function openDb({ requireLocal = false } = {}) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new PlatformError(
      "Ustaw DATABASE_URL — adres bazy Postgres (lokalnie: npm run db:up, potem npm run db:setup).",
    );
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new PlatformError("DATABASE_URL nie jest poprawnym adresem.");
  }
  const host = parsed.host || "?";
  const db = createPgClient(url, { max: 2 });
  let database;
  try {
    ({ database } = await db`select current_database() as database`
      .then(one)
      .catch(failWith(`Nie udało się połączyć z bazą ${host}`)));
    if (requireLocal && !isLocalDatabaseName(database)) {
      throw new PlatformError(
        `Ten skrypt zakłada dane testowe, więc działa tylko na lokalnej bazie (nazwa kończy się na ${LOCAL_DATABASE_SUFFIX}), a DATABASE_URL prowadzi do bazy ${database} (${host}).`,
      );
    }
  } catch (error) {
    await db.end({ timeout: 5 });
    throw error;
  }
  return { db, host, database, local: isLocalDatabaseName(database) };
}

// The database's own message (with its SQLSTATE), never `detail`; a connection error's code when it has no message
// (an AggregateError of a refused connection).
function describeFailure(error) {
  const state = sqlState(error);
  const message = errorMessage(error) || String(error?.code ?? "nieznany błąd");
  return state ? `${state}: ${message}` : message;
}

// A rejection handler: any failure becomes a PlatformError "<message> (<what the database said>)."
function failWith(message) {
  return (error) => {
    throw new PlatformError(`${message} (${describeFailure(error)}).`);
  };
}

export async function createRestaurant(db, name) {
  const row = await db`insert into public.restaurant (name) values (${name.trim()}) returning id, name`
    .then(one)
    .catch(failWith("Nie udało się utworzyć restauracji"));
  return { id: row.id, name: row.name };
}

// Every module on and the paid ones unlocked (event-modules, S-17): the smoke's events A/B and the demo's main event
// exercise every v1 feature. Without it a new event gets the database defaults (AI topics and guessing off).
export const ALL_MODULES = ["questions", "aiTopics", "guessing", "seatingDraw", "tvSpotlight", "pubQuiz"];
export const PAID_MODULES = ["aiTopics", "pubQuiz"];

// A new event of the restaurant; its organizer, TV and restaurant keys come from the database. `allModules` offers and
// switches every module on (see ALL_MODULES) and unlocks the paid ones listed in `unlocked` (default: all of them;
// pub-quiz: the demo leaves the pub quiz for the platform admin's unlock).
export async function createEvent(db, restaurantId, name, { allModules = false, unlocked = PAID_MODULES } = {}) {
  const modules = allModules
    ? {
        modules_available: ALL_MODULES,
        modules_enabled: ALL_MODULES,
        modules_unlocked: PAID_MODULES.filter((module) => unlocked.includes(module)),
      }
    : {};
  // Without `allModules` the module columns are left out of the insert, so their database defaults apply.
  const values = { restaurant_id: restaurantId, name: name.trim(), ...modules };
  const row = await db`
    insert into public.event ${db(values)}
    returning id, name, organizer_key, tv_key, restaurant_key
  `
    .then(one)
    .catch((error) => {
      if (sqlState(error) === FOREIGN_KEY_VIOLATION) {
        throw new PlatformError(`Nie ma restauracji o id ${String(restaurantId)}.`);
      }
      return failWith("Nie udało się utworzyć wydarzenia")(error);
    });
  return {
    id: row.id,
    name: row.name,
    organizerKey: row.organizer_key,
    tvKey: row.tv_key,
    restaurantKey: row.restaurant_key,
  };
}

// The starter question base for a new event (`rows` = starterQuestionRows() from src/lib/questions/seed.ts), added
// like the app adds it: texts already in the event are skipped. Returns how many were added.
export async function insertStarterQuestions(db, eventId, rows) {
  if (rows.length === 0) {
    return 0;
  }
  const values = rows.map((row) => ({ event_id: eventId, category: row.category, text: row.text }));
  // `do nothing … returning` gives only the rows it inserted (as src/lib/questions/service.ts loadStarterQuestions).
  const added = await db`
    insert into public.question ${db(values, "event_id", "category", "text")}
    on conflict (event_id, text_key) do nothing
    returning id
  `.catch(failWith("Nie udało się wczytać bazy startowej pytań"));
  return added.length;
}

// Every restaurant (id and name), by id — the smoke compares the platform panel's list with it.
export async function listRestaurants(db) {
  const rows = await db`select id, name from public.restaurant order by id`.catch(
    failWith("Nie udało się odczytać restauracji z bazy"),
  );
  return rows.map((row) => ({ id: row.id, name: row.name }));
}

// Every event with its restaurant's name, by id. Venue templates (venue-templates, S-15: event rows with is_template)
// are not events: their keys open nothing and are never printed.
export async function listEvents(db) {
  const rows = await db`
    select e.id, e.name, e.organizer_key, e.tv_key, e.restaurant_key, r.name as restaurant_name
    from public.event e
    left join public.restaurant r on r.id = e.restaurant_id
    where e.is_template = false
    order by e.id
  `.catch(failWith("Nie udało się odczytać wydarzeń z bazy"));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    restaurant: row.restaurant_name ?? "?",
    organizerKey: row.organizer_key,
    tvKey: row.tv_key,
    restaurantKey: row.restaurant_key,
  }));
}

// One event row's keys and template flag (venue-templates, S-15: the smoke proves a template's keys open nothing).
export async function readEventKeys(db, eventId) {
  const row = await db`
    select id, organizer_key, tv_key, restaurant_key, is_template from public.event where id = ${Number(eventId)}
  `
    .then(one)
    .catch(failWith(`Nie udało się odczytać wydarzenia ${String(eventId)}`));
  return {
    id: row.id,
    organizerKey: row.organizer_key,
    tvKey: row.tv_key,
    restaurantKey: row.restaurant_key,
    isTemplate: row.is_template,
  };
}

export function eventLinks(baseUrl, event) {
  return {
    organizer: new URL(`/o/${event.organizerKey}`, baseUrl).href,
    tv: new URL(`/tv/${event.tvKey}`, baseUrl).href,
    restaurant: new URL(`/r/${event.restaurantKey}`, baseUrl).href,
  };
}

export function printEventLinks(baseUrl, event) {
  const links = eventLinks(baseUrl, event);
  console.log(`  Organizator: ${links.organizer}`);
  console.log(`  TV:          ${links.tv}`);
  console.log(`  Restauracja: ${links.restaurant}`);
}

// --- Staff accounts (staff-accounts, F-03) ------------------------------------------------------------------------
// The same rules as src/lib/auth (tokens.ts, email.ts, limits.ts), repeated here; tests/scripts/platform-tokens.test.ts
// pins them equal.

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 24 * 60 * 60 * 1000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STAFF_ROLES = new Set(["owner", "manager", "waiter"]);

// 32 random bytes in base64url (43 characters), as the app's session and link tokens.
export function generateSecretToken() {
  return randomBytes(32).toString("base64url");
}

// SHA-256 as 64 lowercase hex characters: what the database stores instead of a token.
export function hashSecretToken(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

// Trimmed lowercase e-mail, or null when it does not look like one (≤ 254 characters).
export function normalizeStaffEmail(raw) {
  const email = String(raw).trim().toLowerCase();
  return email.length <= 254 && EMAIL_PATTERN.test(email) ? email : null;
}

// The account of an e-mail, created (without a password) when missing. `isPlatformAdmin: true` also sets the flag on
// an existing account. Returns { id, email, hasPassword, created }.
export async function ensureStaffAccount(db, { email, displayName = null, isPlatformAdmin = false }) {
  const normalized = normalizeStaffEmail(email);
  if (!normalized) {
    throw new PlatformError(`To nie wygląda na adres e-mail: ${String(email)}`);
  }
  const existing = await db`
    select id, email, password_hash is not null as has_password, is_platform_admin
    from public.staff_account where email = ${normalized}
  `
    .then(maybeOne)
    .catch(failWith("Nie udało się odczytać konta"));
  if (existing) {
    if (isPlatformAdmin && !existing.is_platform_admin) {
      await db`update public.staff_account set is_platform_admin = true where id = ${existing.id}`.catch(
        failWith("Nie udało się nadać uprawnień administratora"),
      );
    }
    return { id: existing.id, email: existing.email, hasPassword: existing.has_password, created: false };
  }
  const name = displayName === null ? null : String(displayName).trim() || null;
  const created = await db`
    insert into public.staff_account (email, display_name, is_platform_admin)
    values (${normalized}, ${name}, ${isPlatformAdmin})
    returning id, email
  `
    .then(one)
    .catch(failWith("Nie udało się założyć konta"));
  return { id: created.id, email: created.email, hasPassword: false, created: true };
}

// The account's role in a restaurant (owner | manager | waiter); an existing membership gets the new role.
export async function addMembership(db, restaurantId, accountId, role) {
  if (!STAFF_ROLES.has(role)) {
    throw new PlatformError(`Nieznana rola: ${String(role)}`);
  }
  await db`
    insert into public.restaurant_member (restaurant_id, account_id, role)
    values (${restaurantId}, ${accountId}, ${role})
    on conflict (restaurant_id, account_id) do update set role = excluded.role
  `.catch(failWith("Nie udało się dodać osoby do restauracji"));
}

// Removes the account's membership of the restaurant (sessions stay; the account then opens nothing there). The smoke
// uses it to drop a helper owner before the sections that count the team; no last-owner check (that is the team
// routes' rule, not the script's).
export async function removeMembership(db, restaurantId, accountId) {
  await db`
    delete from public.restaurant_member
    where restaurant_id = ${Number(restaurantId)} and account_id = ${Number(accountId)}
  `.catch(failWith("Nie udało się usunąć osoby z restauracji"));
}

// A test seam of the smoke (event-waiter-access, S-21b): moves a per-event waiter's expiry one minute into the past, so
// its unused link and code and its session stop working exactly as at noon after the event. Local databases only
// (the smoke refuses any other).
export async function expireEventWaiter(db, waiterId) {
  await db`
    update public.event_waiter set expires_at = ${new Date(Date.now() - 60_000).toISOString()}
    where id = ${Number(waiterId)}
    returning id
  `
    .then(one)
    .catch(failWith(`Nie udało się przeterminować kelnera ${String(waiterId)}`));
}

// privacy-retention (S-26): `purge_event_guest_data` decides the term by the CALLER's clock (`p_now`), so
// `npm run retention` against a hosted database first compares this machine's clock with the database server's —
// `select now()`, a timestamptz in the to_json form "2026-11-10T18:30:00.123456+00:00" — and refuses a skew above
// MAX_CLOCK_SKEW_MS (a laptop with a wrong date would purge events still inside their term). Pure: the skew in ms
// (local minus server), null when the server's time is missing or unreadable.
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

export function clockSkewMs(localMs, serverTime) {
  if (typeof serverTime !== "string" || serverTime.trim() === "" || !Number.isFinite(localMs)) {
    return null;
  }
  const serverMs = Date.parse(serverTime);
  return Number.isFinite(serverMs) ? localMs - serverMs : null;
}

// Pure: the Polish refusal for a skew (null = the clock is fine). An unknown skew is a refusal too: without the
// server's time nothing proves the term.
export function clockSkewProblem(skewMs, maxMs = MAX_CLOCK_SKEW_MS) {
  const limit = `${String(Math.round(maxMs / 60_000))} min`;
  if (skewMs === null || !Number.isFinite(skewMs)) {
    return "Nie udało się odczytać czasu serwera bazy (select now()), więc nie da się sprawdzić zegara tego komputera — nic nie usunięto.";
  }
  if (Math.abs(skewMs) <= maxMs) {
    return null;
  }
  const minutes = Math.round(Math.abs(skewMs) / 60_000);
  const direction = skewMs > 0 ? "spieszy się" : "spóźnia się";
  return `Zegar tego komputera ${direction} o ok. ${String(minutes)} min względem serwera bazy (dopuszczalne ${limit}). Termin danych gości liczy się według tego zegara — ustaw poprawny czas i uruchom ponownie; nic nie usunięto.`;
}

// One cheap query; the local instant is the middle of the round trip (the first query of a run also opens the
// connection, a few ms against the 5-minute limit).
export async function serverClockSkew(db) {
  const before = Date.now();
  const row = await db`select now() as now`.then(one).catch(failWith("Nie udało się odczytać czasu serwera bazy"));
  const after = Date.now();
  return clockSkewMs((before + after) / 2, row.now);
}

// privacy-retention (S-26): the guests' data of events past their restaurant's term — the same DB functions the app's
// guards and lazy sweep call (`expired_guest_data_events`, then `purge_event_guest_data` per event, one transaction
// each; the function itself refuses templates and events inside their term). `restaurantId` null = every restaurant;
// `dryRun` only lists. Returns [{ id, name, date, restaurant, result }] (result null on a dry run).
export async function purgeExpiredGuestData(
  db,
  { restaurantId = null, limit = 1000, dryRun = false, now = new Date() } = {},
) {
  const listed = await rpcRows(db, "expired_guest_data_events", {
    p_now: now.toISOString(),
    p_restaurant_id: restaurantId,
    p_limit: limit,
  }).catch(failWith("Nie udało się odczytać wydarzeń po terminie"));
  const ids = listed.map((row) => Number(row.event_id));
  const events = [];
  for (const id of ids) {
    const event = await db`
      select e.id, e.name, e.event_date, r.name as restaurant_name
      from public.event e
      left join public.restaurant r on r.id = e.restaurant_id
      where e.id = ${id}
    `
      .then(maybeOne)
      .catch(failWith(`Nie udało się odczytać wydarzenia ${String(id)}`));
    let result = null;
    if (!dryRun) {
      const purged = await rpcValue(db, "purge_event_guest_data", { p_event_id: id, p_now: now.toISOString() }).catch(
        failWith(`Nie udało się usunąć danych gości wydarzenia ${String(id)}`),
      );
      if (!purged || typeof purged.status !== "string") {
        throw new PlatformError(`Nie udało się usunąć danych gości wydarzenia ${String(id)} (brak wyniku).`);
      }
      result = purged;
    }
    events.push({
      id,
      name: event?.name ?? "?",
      date: event?.event_date ?? "?",
      restaurant: event?.restaurant_name ?? "?",
      result,
    });
  }
  return events;
}

// A test seam of the smoke (privacy-retention, S-26): moves an event row's date (a venue template's too, which no panel
// route opens). Local databases only (the smoke refuses any other).
export async function setEventDate(db, eventId, date) {
  await db`update public.event set event_date = ${date} where id = ${Number(eventId)} returning id`
    .then(one)
    .catch(failWith(`Nie udało się zmienić daty wydarzenia ${String(eventId)}`));
}

// A one-time link for the account (`invite` or `reset`; its older unused links stop working). Returns the link, its
// expiry and the token (scripts that redeem it over HTTP need it).
export async function issueStaffLink(db, accountId, kind, baseUrl) {
  const token = generateSecretToken();
  const expiresAt = new Date(Date.now() + (kind === "invite" ? INVITE_TTL_MS : RESET_TTL_MS)).toISOString();
  await rpcValue(db, "issue_staff_token", {
    p_account_id: accountId,
    p_kind: kind,
    p_token_hash: hashSecretToken(token),
    p_expires_at: expiresAt,
    p_created_by: null,
  }).catch(failWith("Nie udało się wydać linku"));
  return { url: new URL(`/haslo/${token}`, baseUrl).href, expiresAt, token };
}
