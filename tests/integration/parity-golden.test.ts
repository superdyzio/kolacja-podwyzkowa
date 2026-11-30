import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveAccess } from "@/lib/access/resolve";
import { AiProviderError, type AiTokenUsage, type AiTopicProvider } from "@/lib/ai-topics/provider";
import { generateTopic, getAiTopicUsage, getGuestAiQuota, type GenerateTopicResult } from "@/lib/ai-topics/service";
import {
  addRestaurantMember,
  createStaffAccount,
  findEventMembership,
  findRestaurantMembership,
  getMemberships,
  getSession,
  getTokenInfo,
  issueStaffToken,
  redeemStaffToken,
} from "@/lib/auth/service";
import {
  getEventBranding,
  getRestaurantBranding,
  saveEventLogo,
  saveRestaurantLogo,
  setEventBrandName,
  updateRestaurantBranding,
} from "@/lib/branding/service";
import { createEvent } from "@/lib/event";
import {
  addEventWaiter,
  findWaiterLink,
  getEventWaiters,
  getWaiterSession,
  redeemWaiterLink,
} from "@/lib/event-waiters/service";
import type { NewWaiterSession } from "@/lib/event-waiters/types";
import { eventTiming } from "@/lib/events/dates";
import { getEventCard, listRestaurantEvents, updateEvent } from "@/lib/events/service";
import { isFloorOpen } from "@/lib/floor/rules";
import { getGuestLinks, getGuestState, getGuestStateVersion, setGuestAccess } from "@/lib/guest-links/service";
import {
  getGuessBoard,
  getGuestGuess,
  saveGuessByOrganizer,
  setCorrectAmount,
  submitGuestGuess,
} from "@/lib/guesses/service";
import { addGuests, createGroup, getGuestList } from "@/lib/guests/service";
import { addMenuItem, setEventMenu } from "@/lib/menu/service";
import { addDrinkItem } from "@/lib/orders/drinks-service";
import { fingerprint } from "@/lib/orders/restaurant";
import {
  addOrderItem,
  getOrderBoard,
  getOrderItems,
  getRestaurantView,
  markGuestPiece,
  markOrderPieces,
} from "@/lib/orders/service";
import { getEventExport } from "@/lib/privacy/export-service";
import { guestDataDeleteAfter, isGuestDataExpired } from "@/lib/privacy/rules";
import { dateChangePurgesGuestData, getEventRetention, previewRetentionChange } from "@/lib/privacy/service";
import { addQuestions, deleteQuestion, getQuestionList, loadStarterQuestions } from "@/lib/questions/service";
import { addQuizQuestion, answerQuiz, getGuestQuiz, getQuizBoard, runQuizAction } from "@/lib/quiz/service";
import {
  getGuestRsvp,
  getRsvpBoard,
  readKitchenRsvp,
  readRsvpGuestSources,
  saveRsvpByOrganizer,
  submitGuestRsvp,
  updateRsvpSettings,
} from "@/lib/rsvp/service";
import {
  getLatestSnapshot,
  getNeighbourHistory,
  getPlanVersion,
  getPublishedVersion,
  getSeatingBoard,
  getSeatingVersion,
  getTvSeating,
  publishSeating,
  replaceSeating,
  seatGuest,
  setPinned,
} from "@/lib/seating/service";
import type { DbClient } from "@/lib/supabase-client";
import { getTeam } from "@/lib/team/service";
import { addRoom, addTable, getPlanImage, getVenue, savePlanImage, updateRoom } from "@/lib/venue/service";
import { findWaiterFloorEvent } from "@/lib/waiter-api";
import type { DraftSeatDto, EventWaiterIssuedDto } from "@/types";
import { createTestEvent, hasLocalDb, localDb, localPg, releaseTestEvent, TINY_PNG, type TestEvent } from "./helpers";

// own-postgres, phase 1: golden snapshots of the reads where the port from supabase-js (PostgREST) to postgres.js can
// drift silently — the 19 embedded joins, the bigint sums, the date predicates fed with `event_date`, the
// Date.parse(updated_at) cache versions, the seating paging around max_rows and the `ignoreDuplicates` inserts. One
// fixed fixture is built through the services; every snapshot holds what today's services return, normalised.
//
// The snapshot file (__snapshots__/parity-golden.test.ts.snap) must NOT change in phases 2–4: a diff there is a drift
// report, never a snapshot update.
//
// Normalisation, applied only after the raw format was checked:
// - a NUMBER in an id position (key `id`, `…_id`, `…Id`, `…Ids`) becomes `<kind>#n`, numbered per kind in first-seen
//   order (keys walked alphabetically); a string there stays raw, so an int8-as-string driver shows up as a diff;
// - timestamps: the PostgREST form (`…+00:00`) becomes `<ts>`, the app's `toISOString()` form (`…Z`) `<iso>`, any other
//   timestamp-like text fails the test; dates ("YYYY-MM-DD"), bigints and every other value stay as they are;
// - 43-character secret tokens become `<token>`, 24-character link keys `<key>`, the run's e-mail tag `<tag>`;
// - Date.parse cache versions (numbers above 1e12 under `version` / `planVersion`) become `<version>` after the test
//   asserted their type and the equalities between readers; seating tokens ("<snapshot>.<plan>") keep their snapshot
//   label; the other version tokens are checked against their recomputation and replaced in the test.
// Every `now` is fixed on the event's day in 2030, so neither the retention purge nor the calendar changes a snapshot.

// The waiter's floor guard (waiter-api.ts) takes its clients from getDb() / getPg() (astro:env); here getPg() gives the
// core client and getDb() the supabase-js one (both are needed until phase 3).
const dbModule = vi.hoisted((): { core: unknown; raw: unknown } => ({ core: null, raw: null }));
vi.mock("@/lib/db", () => ({ getDb: () => dbModule.raw, getPg: () => dbModule.core }));

// own-postgres phase 2 ports the services one area at a time (plan.md, phase 2, a–f) and swaps only the opener of that
// area here (localDb → localPg): the fixture writes and the reads of an area all go through its client.
const openCore = localPg; // a. event.ts, access, waiter-api, auth, team
const openEvents = localPg; // b. events, branding, venue
const openGuests = localPg; // c. guests, guest links, RSVP, privacy, export
const openSeating = localDb; // d. seating, event waiters
const openOrders = localDb; // e. orders, drinks, menu
const openGames = localDb; // f. guesses, questions, quiz, AI topics

// 20:00 in Warsaw on the event's day: the floor is open, the RSVP deadline is past, the retention term far away.
const NOW = new Date("2030-06-15T18:00:00.000Z");
const EVENT_DATE = "2030-06-15";
const PAGING_DATE = "2030-06-01";
const RSVP_DEADLINE = "2030-06-10T18:00:00.000Z";
const PASSWORD = "parytet-haslo-2030";
// Seats per paging snapshot × snapshots: 150 × 7 = 1050 seat rows, past one PostgREST page (max_rows = 1000).
const PAGING_GUESTS = 150;
const PAGING_SNAPSHOTS = 7;
const PAGING_TABLE_SEATS = 30;

// --- Normalisation --------------------------------------------------------------------------------------------------

const PG_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?\+00:00$/;
const ISO_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const TIMESTAMP_LIKE = /^\d{4}-\d\d-\d\d[T ]\d\d:/;
const SECRET_TOKEN = /(?<![\w-])[\w-]{43}(?![\w-])/g;
const ACCESS_KEY = /(?<![\w-])[\w-]{24}(?![\w-])/g;
const SEATING_TOKEN = /^(\d+)(?:-(\d+))?\.(\d+)$/;
const VERSION_KEYS = new Set(["version", "planVersion"]);
// The kind of a bare `id` by the key of the object (or array) holding it, where the singular of that key is not it.
const PARENT_KINDS: Partial<Record<string, string>> = {
  upcoming: "event",
  past: "event",
  archived: "event",
  card: "event",
  menu: "menuitem",
  latest: "snapshot",
  issued: "waiter",
  sources: "guest",
  added: "question",
  own: "question",
  missing: "guest",
  tableItems: "item",
  unassigned: "item",
};
const KIND_ALIASES: Partial<Record<string, string>> = { member: "guest" };
// Arrays of ids under a key that does not say so (NeighbourHistoryDto.pairs: [guestId, guestId][]).
const ID_ARRAY_KEYS: Partial<Record<string, string>> = { pairs: "guest" };

function kindName(raw: string): string {
  const name = raw.replace(/_/g, "").toLowerCase();
  return KIND_ALIASES[name] ?? name;
}

function idKind(key: string, parent: string): string | null {
  if (key === "id") {
    return kindName(PARENT_KINDS[parent] ?? parent.replace(/s$/, ""));
  }
  const match = /^(.+?)(?:_id|Id)$/.exec(key);
  return match ? kindName(match[1]) : null;
}

function idArrayKind(key: string): string | null {
  const match = /^(.+?)(?:_ids|Ids)$/.exec(key);
  return match ? kindName(match[1]) : (ID_ARRAY_KEYS[key] ?? null);
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

class Normaliser {
  private readonly labels = new Map<string, string>();
  private readonly counts = new Map<string, number>();

  constructor(private readonly tag: string) {}

  private label(kind: string, value: number): string {
    const key = `${kind}:${value}`;
    const known = this.labels.get(key);
    if (known) {
      return known;
    }
    const next = (this.counts.get(kind) ?? 0) + 1;
    this.counts.set(kind, next);
    const label = `${kind}#${next}`;
    this.labels.set(key, label);
    return label;
  }

  private text(value: string, key: string, path: string): string {
    if (TIMESTAMP_LIKE.test(value)) {
      if (PG_TIMESTAMP.test(value)) {
        return "<ts>";
      }
      if (ISO_TIMESTAMP.test(value)) {
        return "<iso>";
      }
      throw new Error(`${path}: znacznik czasu w nieznanym formacie: ${value}`);
    }
    if (key === "version") {
      const seating = SEATING_TOKEN.exec(value);
      if (seating) {
        const [, snapshot, erased, plan] = seating;
        const snapshotLabel = snapshot === "0" ? "0" : this.label("snapshot", Number(snapshot));
        return `${snapshotLabel}${erased ? `-${erased}` : ""}.${plan === "0" ? "0" : "<version>"}`;
      }
      if (!value.startsWith("<")) {
        throw new Error(`${path}: nieznany token wersji ${value} (znormalizuj go w teście)`);
      }
      return value;
    }
    const masked = value.replace(SECRET_TOKEN, "<token>").replace(ACCESS_KEY, "<key>");
    return masked.replaceAll(this.tag, "<tag>");
  }

  walk(value: unknown, key: string, parent: string, path: string): unknown {
    if (value === null || value === undefined || typeof value === "boolean") {
      return value;
    }
    if (typeof value === "number") {
      const kind = idKind(key, parent);
      if (kind !== null) {
        return this.label(kind, value);
      }
      return VERSION_KEYS.has(key) && Number.isSafeInteger(value) && value > 1e12 ? "<version>" : value;
    }
    if (typeof value === "string") {
      return this.text(value, key, path);
    }
    if (Array.isArray(value)) {
      const kind = idArrayKind(key);
      return value.map((item: unknown, index) =>
        kind !== null && typeof item === "number"
          ? this.label(kind, item)
          : this.walk(item, key, parent, `${path}[${index}]`),
      );
    }
    if (typeof value === "object" && isPlainObject(value)) {
      const out: Record<string, unknown> = {};
      for (const field of Object.keys(value).sort()) {
        out[field] = this.walk(value[field], field, key || parent, `${path}.${field}`);
      }
      return out;
    }
    throw new Error(`${path}: ${Object.prototype.toString.call(value)} — zamień na zwykłe dane przed migawką`);
  }
}

// --- Fixture helpers ------------------------------------------------------------------------------------------------

function want<T extends { status: string }, S extends T["status"]>(result: T, status: S): Extract<T, { status: S }> {
  if (result.status !== status) {
    throw new Error(`Oczekiwano „${status}”, jest ${JSON.stringify(result)}`);
  }
  return result as Extract<T, { status: S }>;
}

function present<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Brak: ${what}`);
  }
  return value;
}

// A provider that bills tokens like Claude does, without any network (tests/setup/no-ai-network.ts blocks the host).
function billed(model: string, usage: AiTokenUsage, failure?: AiProviderError): AiTopicProvider {
  return {
    kind: "anthropic",
    model,
    ready: true,
    generate: () =>
      failure ? Promise.reject(failure) : Promise.resolve({ text: "Najlepsza kolacja w twoim życiu?", usage }),
  };
}

function tokenOfPath(path: string, prefix: string): string {
  if (!path.startsWith(prefix)) {
    throw new Error(`Nieoczekiwana ścieżka ${path}`);
  }
  return path.slice(prefix.length);
}

describe.skipIf(!hasLocalDb)("parity golden snapshots (own-postgres)", () => {
  // Fixture bookkeeping only (createTestEvent / releaseTestEvent / clean-up); the test helpers move in phase 3.
  let raw: DbClient;
  let coreDb: ReturnType<typeof openCore>;
  let eventsDb: ReturnType<typeof openEvents>;
  let guestsDb: ReturnType<typeof openGuests>;
  let seatingDb: ReturnType<typeof openSeating>;
  let ordersDb: ReturnType<typeof openOrders>;
  let gamesDb: ReturnType<typeof openGames>;

  // The staff e-mails are unique across the platform: one random tag per run, normalised to `<tag>`.
  const tag = randomUUID().slice(0, 8);
  let event: TestEvent | undefined;
  let pagingEventId: number | undefined;
  const accountIds: number[] = [];

  let restaurantId = 0;
  let eventId = 0;
  const guests: Record<string, { id: number; displayName: string }> = {};
  const tables: Record<string, number> = {};
  const menu: Record<string, number> = {};
  const pagingNames = new Map<number, string>();
  let savedPlanVersion = 0;
  let ownerId = 0;
  let managerId = 0;
  let ownerSessionToken = "";
  let managerInviteToken = "";
  let unusedWaiter: EventWaiterIssuedDto | undefined;
  let redeemedWaiter: EventWaiterIssuedDto | undefined;
  let waiterSession: NewWaiterSession | undefined;
  const questionResults: Record<string, unknown> = {};
  const topicResults: GenerateTopicResult[] = [];

  function normalise(value: Record<string, unknown>): unknown {
    return new Normaliser(tag).walk(value, "", "root", "$");
  }

  function guest(name: string): { id: number; displayName: string } {
    return present(guests[name], `gość ${name}`);
  }

  beforeAll(async () => {
    raw = localDb();
    coreDb = openCore();
    eventsDb = openEvents();
    guestsDb = openGuests();
    seatingDb = openSeating();
    ordersDb = openOrders();
    gamesDb = openGames();
    dbModule.core = coreDb;
    dbModule.raw = raw;

    event = await createTestEvent(raw, "parytet");
    restaurantId = event.restaurantId;
    eventId = event.id;

    // b. The event's fixed name, date and size; the brand, the logos and the plan image (cache versions).
    expect(
      await updateEvent(eventsDb, restaurantId, eventId, {
        name: "Kolacja Parytet",
        date: EVENT_DATE,
        expectedGuests: 40,
      }),
    ).toBe("updated");
    await updateRestaurantBranding(eventsDb, restaurantId, { name: "Restauracja Parytet", color: "#2a6f97" });
    want(await saveRestaurantLogo(eventsDb, restaurantId, TINY_PNG), "saved");
    await setEventBrandName(eventsDb, eventId, "Firma Klienta");
    want(await saveEventLogo(eventsDb, eventId, TINY_PNG), "saved");
    const savingFrom = Date.now();
    savedPlanVersion = want(await savePlanImage(eventsDb, eventId, TINY_PNG), "saved").plan.version;
    // The version is the save's own instant to the millisecond (updated_at written by the app, read back).
    expect(savedPlanVersion).toBeGreaterThanOrEqual(savingFrom);
    expect(savedPlanVersion).toBeLessThanOrEqual(Date.now());

    // b. Two rooms (one outlined) and three tables („Stolik 2” before „Stolik 10”).
    const hall = want(await addRoom(eventsDb, eventId, "Sala Główna"), "added").room.id;
    const garden = want(await addRoom(eventsDb, eventId, "Ogród"), "added").room.id;
    want(
      await updateRoom(eventsDb, eventId, hall, { outline: { x: 0.1, y: 0.1, width: 0.5, height: 0.4 } }),
      "updated",
    );
    for (const [name, fields] of [
      ["Stolik 1", { roomId: hall, seatCount: 6, shape: "round", x: 0.2, y: 0.3 }],
      ["Stolik 2", { roomId: hall, seatCount: 4, shape: "rectangular", x: 0.6, y: 0.3, rotation: 90 }],
      ["Stolik 10", { roomId: garden, seatCount: 4, shape: "round", x: 0.5, y: 0.7 }],
    ] as const) {
      tables[name] = want(await addTable(eventsDb, eventId, { name, ...fields }), "added").table.id;
    }

    // c. Guests with diets (health data stays in the organizer's readers), a group and the guest links on.
    const added = want(
      await addGuests(guestsDb, eventId, [
        { name: "Anna Nowak", diets: ["vegetarian"], dietNote: "Bez cebuli" },
        { name: "Bartek Kowalski", diets: ["gluten-free", "nut-allergy"] },
        "Celina Wiśniewska",
        "Darek Zieliński",
        "Ewa Łukasik",
        "Filip Żak",
      ]),
      "added",
    );
    for (const row of added.added) {
      guests[row.displayName] = { id: row.id, displayName: row.displayName };
    }
    want(await createGroup(guestsDb, eventId, [guest("Anna Nowak").id, guest("Bartek Kowalski").id]), "created");
    await setGuestAccess(guestsDb, eventId, true);

    // d. The working seating (one pinned guest, Filip unseated), published twice so a previous snapshot exists.
    for (const [name, table, seat] of [
      ["Anna Nowak", "Stolik 1", 1],
      ["Bartek Kowalski", "Stolik 1", 2],
      ["Celina Wiśniewska", "Stolik 1", 3],
      ["Darek Zieliński", "Stolik 2", 1],
      ["Ewa Łukasik", "Stolik 10", 1],
    ] as const) {
      want(await seatGuest(seatingDb, eventId, guest(name).id, present(tables[table], table), seat), "seated");
    }
    want(await setPinned(seatingDb, eventId, guest("Anna Nowak").id, true), "updated");
    want(await publishSeating(seatingDb, eventId), "published");
    want(
      await seatGuest(seatingDb, eventId, guest("Darek Zieliński").id, present(tables["Stolik 2"], "S2"), 2),
      "seated",
    );
    want(await publishSeating(seatingDb, eventId), "published");

    // e. The restaurant's menu and the event's reduced menu (the RSVP options come from it).
    for (const [name, course, priceGrosze] of [
      ["Rosół", "soup", 1_800],
      ["Schab", "main", 4_200],
      ["Pierogi", "main", 3_500],
      ["Sernik", "dessert", 1_900],
      ["Kompot", "drinks", 800],
    ] as const) {
      menu[name] = want(await addMenuItem(ordersDb, restaurantId, { name, course, priceGrosze }), "added").id;
    }
    const offered = ["Rosół", "Schab", "Pierogi", "Sernik"].map((name) => present(menu[name], name));
    want(await setEventMenu(ordersDb, eventId, "reduced", offered), "updated");

    // c. RSVP: a deadline before the event (the DB clock of the run is years earlier, so guests may still answer),
    // two options; a yes with a dish, a yes without, a no by the organizer (Filip becomes absent), three without.
    want(
      await updateRsvpSettings(guestsDb, eventId, { deadline: RSVP_DEADLINE, options: ["Schab", "Pierogi"] }, NOW),
      "updated",
    );
    want(await submitGuestRsvp(guestsDb, eventId, guest("Anna Nowak").id, true, "Schab"), "saved");
    want(await submitGuestRsvp(guestsDb, eventId, guest("Bartek Kowalski").id, true, null), "saved");
    want(await saveRsvpByOrganizer(guestsDb, eventId, guest("Filip Żak").id, false, null), "saved");

    // e. Order lines: a guest's (pieces by the organizer and the guest), another guest's, the table's (a tablemate's
    // piece), one unassigned without pieces; a drink on the bill.
    for (const input of [
      {
        name: "Schab",
        note: null,
        quantity: 2,
        unitPriceGrosze: 4_200,
        assignment: { guestId: guest("Anna Nowak").id },
        course: "main",
        menuItemId: menu.Schab,
      },
      {
        name: "Rosół",
        note: "Bez makaronu",
        quantity: 1,
        unitPriceGrosze: 1_800,
        assignment: { guestId: guest("Bartek Kowalski").id },
        course: "soup",
        menuItemId: menu["Rosół"],
      },
      {
        name: "Wino",
        note: null,
        quantity: 3,
        unitPriceGrosze: 9_900,
        assignment: { tableId: present(tables["Stolik 1"], "S1") },
      },
      { name: "Chleb", note: null, quantity: 1, unitPriceGrosze: 500, assignment: null },
    ] as const) {
      want(await addOrderItem(ordersDb, eventId, input), "added");
    }
    const items = new Map((await getOrderItems(ordersDb, eventId)).map((item) => [item.name, item.id]));
    const schab = present(items.get("Schab"), "Schab");
    const wino = present(items.get("Wino"), "Wino");
    want(await markOrderPieces(ordersDb, eventId, schab, [1], true), "marked");
    want(await markGuestPiece(ordersDb, eventId, guest("Anna Nowak").id, schab, 2, true), "marked");
    want(await markGuestPiece(ordersDb, eventId, guest("Bartek Kowalski").id, wino, 1, true), "marked");
    want(await addDrinkItem(ordersDb, eventId, { name: "Woda", quantity: 4, unitPriceGrosze: 700 }), "added");

    // f. Guesses: by the organizer with a place, by guests with and without one; the correct amount for the ranking.
    want(await saveGuessByOrganizer(gamesDb, eventId, guest("Celina Wiśniewska").id, 123_400, 2), "saved");
    want(await submitGuestGuess(gamesDb, eventId, guest("Anna Nowak").id, 150_000, 1), "saved");
    want(await submitGuestGuess(gamesDb, eventId, guest("Bartek Kowalski").id, 99_900), "saved");
    await setCorrectAmount(gamesDb, eventId, 140_000);

    // f. Questions: two pastes (the second with a duplicate in another letter case), then the starter base reloaded
    // after one of its questions was deleted — the `ignoreDuplicates` insert returns only the new row, then none.
    questionResults.firstPaste = await addQuestions(gamesDb, eventId, "generyczne", [
      "Parytet: co jadłeś na śniadanie?",
      "Parytet: ulubiony film?",
    ]);
    questionResults.secondPaste = await addQuestions(gamesDb, eventId, "refleksyjne", [
      "PARYTET: ULUBIONY FILM?",
      "Parytet: najlepsza podróż?",
    ]);
    const starter = present(
      (await getQuestionList(gamesDb, eventId)).questions.find((question) => !question.text.startsWith("Parytet")),
      "pytanie startowe",
    );
    want(await deleteQuestion(gamesDb, eventId, starter.id), "deleted");
    questionResults.reloadAfterDelete = await loadStarterQuestions(localPg(), eventId);
    questionResults.reloadAgain = await loadStarterQuestions(localPg(), eventId);

    // f. The pub quiz: two questions, the first answered and closed, the second open with one answer.
    const q1 = want(
      await addQuizQuestion(gamesDb, eventId, {
        text: "Stolica Polski?",
        options: ["Kraków", "Warszawa", "Gdańsk"],
        correct: 1,
      }),
      "added",
    ).id;
    const q2 = want(
      await addQuizQuestion(gamesDb, eventId, { text: "Ile nóg ma pająk?", options: ["6", "8"], correct: 1 }),
      "added",
    ).id;
    want(await runQuizAction(gamesDb, eventId, { action: "start" }), "done");
    want(await runQuizAction(gamesDb, eventId, { action: "ask", questionId: q1 }), "done");
    want(await answerQuiz(gamesDb, eventId, guest("Anna Nowak").id, q1, 1), "saved");
    want(await answerQuiz(gamesDb, eventId, guest("Bartek Kowalski").id, q1, 0), "saved");
    want(await runQuizAction(gamesDb, eventId, { action: "close" }), "done");
    want(await runQuizAction(gamesDb, eventId, { action: "ask", questionId: q2 }), "done");
    want(await answerQuiz(gamesDb, eventId, guest("Anna Nowak").id, q2, 1), "saved");

    // f. AI topics with billed tokens: two attempts per model, the haiku input sum past int4 (3 000 000 000), one
    // guest attempt and a billed failure last (the organizer's hint).
    const attempts: [string, number | null, AiTokenUsage, AiProviderError?][] = [
      ["claude-haiku-5-5", null, { inputTokens: 1_500_000_000, outputTokens: 200 }],
      ["claude-haiku-5-5", null, { inputTokens: 1_500_000_000, outputTokens: 300 }],
      ["claude-sonnet-5", guest("Anna Nowak").id, { inputTokens: 120, outputTokens: 40 }],
      ["claude-sonnet-5", null, { inputTokens: 80, outputTokens: 25 }],
    ];
    const refusal = new AiProviderError("refusal", undefined, "AI: odmowa", { inputTokens: 50, outputTokens: 5 });
    attempts.push(["claude-sonnet-5", null, { inputTokens: 0, outputTokens: 0 }, refusal]);
    for (const [model, guestId, usage, failure] of attempts) {
      topicResults.push(
        await generateTopic(
          gamesDb,
          eventId,
          billed(model, usage, failure),
          { guestId, category: "generyczne", locale: "pl" },
          { random: () => 0 },
        ),
      );
    }

    // a. Staff: an owner who set the password from the invitation (a session), a manager with a pending invitation.
    const owner = want(
      await createStaffAccount(coreDb, {
        email: `parytet.wlasciciel.${tag}@test.stolik`,
        displayName: "Wiktor Właściciel",
      }),
      "created",
    );
    ownerId = owner.id;
    accountIds.push(ownerId);
    await addRestaurantMember(coreDb, restaurantId, ownerId, "owner");
    const ownerInvite = want(await issueStaffToken(coreDb, ownerId, "invite"), "issued");
    ownerSessionToken = want(
      await redeemStaffToken(coreDb, ownerInvite.token, { password: PASSWORD, repeat: PASSWORD }),
      "ok",
    ).session.token;
    const manager = want(
      await createStaffAccount(coreDb, { email: `parytet.menedzer.${tag}@test.stolik`, displayName: "Maria Menedżer" }),
      "created",
    );
    managerId = manager.id;
    accountIds.push(managerId);
    await addRestaurantMember(coreDb, restaurantId, managerId, "manager");
    managerInviteToken = want(await issueStaffToken(coreDb, managerId, "invite", ownerId), "issued").token;

    // d. Per-event waiters: one with an unused link, one who came in through the link (a waiter session).
    unusedWaiter = want(
      await addEventWaiter(seatingDb, { restaurantId, eventId, name: "Kuba Kelner", createdBy: ownerId }),
      "added",
    ).issued;
    redeemedWaiter = want(
      await addEventWaiter(seatingDb, { restaurantId, eventId, name: "Ola Kelnerka", createdBy: ownerId }),
      "added",
    ).issued;
    waiterSession = want(
      await redeemWaiterLink(seatingDb, tokenOfPath(redeemedWaiter.path, "/kelner/"), NOW),
      "ok",
    ).session;

    // The paging event (same restaurant, earlier date): 150 guests on five 30-seat tables, seven different
    // arrangements published through replace_seating (a jsonb array argument).
    pagingEventId = want(
      await createEvent(coreDb, { restaurantId, name: "Kolacja Parytet — stronicowanie", date: PAGING_DATE }),
      "created",
    ).event.id;
    const names = Array.from({ length: PAGING_GUESTS }, (_, index) => `Gość ${String(index + 1).padStart(3, "0")}`);
    const pagingGuests = want(await addGuests(guestsDb, pagingEventId, names), "added").added;
    for (const row of pagingGuests) {
      pagingNames.set(row.id, row.displayName);
    }
    const bigHall = want(await addRoom(eventsDb, pagingEventId, "Sala Duża"), "added").room.id;
    const pagingTables: number[] = [];
    for (let index = 0; index < PAGING_GUESTS / PAGING_TABLE_SEATS; index++) {
      const table = await addTable(eventsDb, pagingEventId, {
        roomId: bigHall,
        name: `Stół ${index + 1}`,
        seatCount: PAGING_TABLE_SEATS,
        shape: "round",
        x: 0.1 + 0.2 * index,
        y: 0.5,
      });
      pagingTables.push(want(table, "added").table.id);
    }
    for (let shift = 0; shift < PAGING_SNAPSHOTS; shift++) {
      const seats: DraftSeatDto[] = pagingGuests.map((row, index) => {
        const position = (index + shift) % PAGING_GUESTS;
        return {
          guestId: row.id,
          tableId: present(pagingTables[Math.floor(position / PAGING_TABLE_SEATS)], "stół"),
          seat: (position % PAGING_TABLE_SEATS) + 1,
        };
      });
      want(await replaceSeating(seatingDb, pagingEventId, seats), "replaced");
      want(await publishSeating(seatingDb, pagingEventId), "published");
    }
  }, 120_000);

  afterAll(async () => {
    if (pagingEventId !== undefined) {
      const deleted = await raw.from("event").delete().eq("id", pagingEventId);
      if (deleted.error) {
        throw new Error(deleted.error.message);
      }
    }
    await releaseTestEvent(raw, event);
    if (accountIds.length > 0) {
      const deleted = await raw.from("staff_account").delete().in("id", accountIds);
      if (deleted.error) {
        throw new Error(deleted.error.message);
      }
    }
  });

  it("a. staff accounts: the auth service's embeds (token, session, memberships) and the team", async () => {
    const session = present(await getSession(coreDb, ownerSessionToken), "sesja");
    expect(session.expiresAt).toMatch(PG_TIMESTAMP);
    expect(
      normalise({
        tokenInfo: await getTokenInfo(coreDb, managerInviteToken),
        session,
        memberships: await getMemberships(coreDb, ownerId),
        restaurantMembership: await findRestaurantMembership(coreDb, ownerId, restaurantId),
        managerMembership: await findRestaurantMembership(coreDb, managerId, restaurantId),
        eventMembership: await findEventMembership(coreDb, ownerId, eventId, NOW),
        team: await getTeam(coreDb, restaurantId, { accountId: ownerId, role: "owner" }),
      }),
    ).toMatchSnapshot();
  });

  it("a. link keys: resolveAccess for every role (the guest's two-level embed with the retention columns)", async () => {
    const keys = present(event, "wydarzenie");
    const links = await getGuestLinks(guestsDb, eventId);
    const annaKey = present(
      links.guests.find((row) => row.id === guest("Anna Nowak").id),
      "link Anny",
    ).key;
    expect(
      normalise({
        organizer: await resolveAccess(coreDb, "organizer", keys.organizerKey, NOW),
        tv: await resolveAccess(coreDb, "tv", keys.tvKey, NOW),
        restaurant: await resolveAccess(coreDb, "restaurant", keys.restaurantKey, NOW),
        guest: await resolveAccess(coreDb, "guest", annaKey, NOW),
        unknownGuest: await resolveAccess(coreDb, "guest", "A".repeat(24), NOW),
      }),
    ).toMatchSnapshot();
  });

  it("a. the waiter's floor guard (waiter-api.ts: the event with its restaurant embedded)", async () => {
    const waiter = present(await getWaiterSession(seatingDb, present(waiterSession, "sesja kelnera").token), "kelner");
    const locals: App.Locals = { access: null, locale: "pl", staff: null, staffRequest: null, waiter };
    const floor = present(await findWaiterFloorEvent(locals, String(eventId), NOW), "sala kelnera");
    expect(
      normalise({
        floor: { event: floor.event, date: floor.date, waiter: floor.waiter },
        anotherId: await findWaiterFloorEvent(locals, String(present(pagingEventId, "drugie wydarzenie")), NOW),
        dayAfterNoon: await findWaiterFloorEvent(locals, String(eventId), new Date("2030-06-16T11:00:00.000Z")),
      }),
    ).toMatchSnapshot();
  });

  it("b. the event card and the restaurant's lists, with the date predicates fed by event_date", async () => {
    const card = present(await getEventCard(eventsDb, restaurantId, eventId, NOW), "karta");
    const list = await listRestaurantEvents(eventsDb, restaurantId, NOW);
    // The day before, the event's morning, its evening (NOW), the next morning (still „today” until noon), after noon.
    const instants: Record<string, Date> = {
      dayBefore: new Date("2030-06-14T12:00:00.000Z"),
      eventMorning: new Date("2030-06-15T09:00:00.000Z"),
      eventEvening: NOW,
      nextMorning: new Date("2030-06-16T09:00:00.000Z"),
      nextAfternoon: new Date("2030-06-16T11:00:00.000Z"),
    };
    expect(
      normalise({
        card,
        list,
        // The calendar rules with the date as the service returned it (string comparisons in events/dates.ts).
        timing: Object.fromEntries(
          Object.entries(instants).map(([label, instant]) => [
            label,
            { timing: eventTiming(card.date, instant), floorOpen: isFloorOpen(card.date, card.archivedAt, instant) },
          ]),
        ),
      }),
    ).toMatchSnapshot();
  });

  it("b. branding and venue: the Date.parse(updated_at) cache versions agree across readers", async () => {
    const eventBranding = present(await getEventBranding(eventsDb, eventId), "marka wydarzenia");
    const restaurantBranding = present(await getRestaurantBranding(eventsDb, restaurantId), "marka lokalu");
    const venue = await getVenue(eventsDb, eventId);
    const image = present(await getPlanImage(eventsDb, eventId), "plan");
    const planVersion = await getPlanVersion(seatingDb, eventId);

    const versions = [
      savedPlanVersion,
      venue.plan?.version,
      image.version,
      planVersion,
      eventBranding.client.logo?.version,
      eventBranding.restaurant.logo?.version,
      restaurantBranding.logo?.version,
    ];
    for (const version of versions) {
      expect(typeof version).toBe("number");
      expect(Number.isSafeInteger(version)).toBe(true);
    }
    expect(venue.plan?.version).toBe(savedPlanVersion);
    expect(image.version).toBe(savedPlanVersion);
    expect(planVersion).toBe(savedPlanVersion);
    expect(eventBranding.restaurant.logo?.version).toBe(restaurantBranding.logo?.version);

    expect(
      normalise({
        eventBranding,
        restaurantBranding,
        venue,
        planImage: {
          mimeType: image.mimeType,
          version: image.version,
          bytes: image.bytes.length,
          sameBytes: image.bytes.every((byte, index) => byte === TINY_PNG[index]),
        },
        planVersion,
      }),
    ).toMatchSnapshot();
  });

  it("c. guests: the list, the links and the guest's phone (guest-links seat embed, guesses embed)", async () => {
    const published = await getPublishedVersion(seatingDb, eventId);
    const phones: Record<string, unknown> = {};
    for (const name of ["Anna Nowak", "Filip Żak"]) {
      const { id, displayName } = guest(name);
      const state = await getGuestState(gamesDb, guestsDb, eventId, { id, displayName });
      // The 204 path builds the same token from the same reads.
      expect(state.version).toBe(await getGuestStateVersion(gamesDb, guestsDb, eventId, { id, displayName }));
      expect(state.version.startsWith(`${published.version}.`)).toBe(true);
      const [, ...tail] = state.version.slice(published.version.length + 1).split(".");
      phones[name] = { ...state, version: ["<seating>", "<hash>", ...tail].join(".") };
    }
    expect(
      normalise({
        guestList: await getGuestList(guestsDb, eventId),
        links: await getGuestLinks(guestsDb, eventId),
        phones,
      }),
    ).toMatchSnapshot();
  });

  it("c. RSVP: the answers with their dish embedded, the board and the kitchen's rows", async () => {
    const board = present(await getRsvpBoard(guestsDb, eventId, NOW), "tablica RSVP");
    // A fixed instant: the board re-emits it with toISOString(), so it must come back exactly.
    expect(board.deadline).toBe(RSVP_DEADLINE);
    const kitchen = await readKitchenRsvp(guestsDb, eventId);
    expect(
      normalise({
        // readRsvpGuestSources promises no order (two unordered reads): sorted here by guest id.
        sources: (await readRsvpGuestSources(guestsDb, eventId)).sort((a, b) => a.id - b.id),
        board,
        // A Map keyed by guest id in row order: sorted entries.
        kitchen: {
          hasOptions: kitchen.hasOptions,
          answers: [...kitchen.answers].sort(([a], [b]) => a - b).map(([guestId, answer]) => ({ guestId, ...answer })),
        },
        phoneAnna: await getGuestRsvp(guestsDb, eventId, guest("Anna Nowak").id),
        phoneCelina: await getGuestRsvp(guestsDb, eventId, guest("Celina Wiśniewska").id),
      }),
    ).toMatchSnapshot();
  });

  it("c. privacy: the retention embed, the date predicates and the preview of a shorter term", async () => {
    const retention = present(await getEventRetention(guestsDb, eventId), "termin");
    expect(
      normalise({
        retention,
        // The same date, a day earlier (still kept) and a date past the term (the warning).
        sameDate: await dateChangePurgesGuestData(guestsDb, eventId, EVENT_DATE, NOW),
        dayEarlier: await dateChangePurgesGuestData(guestsDb, eventId, "2030-06-14", NOW),
        pastTheTerm: await dateChangePurgesGuestData(guestsDb, eventId, "2030-05-01", NOW),
        previewOneDay: await previewRetentionChange(guestsDb, restaurantId, 1, NOW),
        previewSameTerm: await previewRetentionChange(guestsDb, restaurantId, retention.retentionDays, NOW),
        // privacy/rules.ts with the date as the service returned it.
        rules: {
          deleteAfter: guestDataDeleteAfter(retention.eventDate, retention.retentionDays),
          expiredNow: isGuestDataExpired(retention.eventDate, retention.retentionDays, NOW),
          expiredOnTheLastDay: isGuestDataExpired(
            retention.eventDate,
            retention.retentionDays,
            new Date("2030-07-15T21:00:00.000Z"),
          ),
          expiredTheDayAfter: isGuestDataExpired(
            retention.eventDate,
            retention.retentionDays,
            new Date("2030-07-15T22:00:00.000Z"),
          ),
        },
      }),
    ).toMatchSnapshot();
  });

  it("c. privacy: the event export (its restaurant embed and every service it composes)", async () => {
    expect(
      normalise({ export: await getEventExport(gamesDb, guestsDb, restaurantId, eventId, NOW) }),
    ).toMatchSnapshot();
  });

  it("d. seating: the board, the latest snapshot and the published versions", async () => {
    const latest = present(await getLatestSnapshot(seatingDb, eventId), "migawka");
    const published = await getPublishedVersion(seatingDb, eventId);
    const tv = await getTvSeating(seatingDb, eventId);
    const board = await getSeatingBoard(seatingDb, eventId);
    expect(published.snapshotId).toBe(latest.id);
    expect(published.planVersion).toBe(savedPlanVersion);
    expect(published.version).toBe(`${latest.id}.${savedPlanVersion}`);
    expect(tv.version).toBe(await getSeatingVersion(seatingDb, eventId));
    expect(board.published?.snapshotId).toBe(latest.id);
    const tableName = new Map(latest.tables.map((table) => [table.snapshotTableId, table.name]));
    expect(
      normalise({
        board,
        // readSnapshot reads the snapshot's tables and seats without an order: sorted here by name and seat.
        latest: {
          ...latest,
          tables: [...latest.tables].sort((a, b) => a.name.localeCompare(b.name, "pl")),
          seats: [...latest.seats].sort(
            (a, b) =>
              (tableName.get(a.snapshotTableId) ?? "").localeCompare(tableName.get(b.snapshotTableId) ?? "", "pl") ||
              a.seat - b.seat,
          ),
        },
        published,
        tv,
        neighbours: await getNeighbourHistory(seatingDb, eventId),
      }),
    ).toMatchSnapshot();
  });

  it("d. seating: the neighbour history pages past max_rows (7 snapshots × 150 seats)", async () => {
    const history = await getNeighbourHistory(seatingDb, present(pagingEventId, "wydarzenie stronicowania"));
    expect(history.snapshotCount).toBe(PAGING_SNAPSHOTS);
    const nameOf = (id: unknown): string =>
      typeof id === "number" ? (pagingNames.get(id) ?? `?${id}`) : `!${typeof id}:${String(id)}`;
    expect(
      normalise({
        snapshotCount: history.snapshotCount,
        pairCount: history.pairs.length,
        pairs: history.pairs.map(([a, b]) => `${nameOf(a)} | ${nameOf(b)}`),
      }),
    ).toMatchSnapshot();
  });

  it("d. per-event waiters: the list, the link (event with its restaurant embedded) and the session", async () => {
    const unused = present(unusedWaiter, "kelner bez wejścia");
    const redeemed = present(redeemedWaiter, "kelner po wejściu");
    // Noon of the day after the event in Warsaw (CEST): computed by the DB from event_date.
    expect(unused.expiresAt).toBe("2030-06-16T10:00:00.000Z");
    const issued = [unused, redeemed].map((row) => {
      expect(row.code.startsWith(`${row.id}-`)).toBe(true);
      return { ...row, code: "<code>" };
    });
    expect(
      normalise({
        issued,
        list: await getEventWaiters(seatingDb, restaurantId, eventId, NOW),
        link: await findWaiterLink(seatingDb, tokenOfPath(unused.path, "/kelner/"), NOW),
        usedLink: await findWaiterLink(seatingDb, tokenOfPath(redeemed.path, "/kelner/"), NOW),
        session: await getWaiterSession(seatingDb, present(waiterSession, "sesja kelnera").token),
      }),
    ).toMatchSnapshot();
  });

  it("e. orders: the lines with their pieces embedded (one-to-many), the board and the restaurant's view", async () => {
    const view = await getRestaurantView(ordersDb, eventId);
    const { version, ...content } = view;
    // The tablet's token is the fingerprint of everything else (it holds ids and the plan version).
    expect(version).toBe(fingerprint(JSON.stringify(content)));
    expect(
      normalise({
        items: await getOrderItems(ordersDb, eventId),
        board: await getOrderBoard(ordersDb, eventId),
        restaurantView: { ...view, version: "<fingerprint>" },
      }),
    ).toMatchSnapshot();
  });

  it("f. guesses: the board and the guest's own guess (the guest row with the event and the guess embedded)", async () => {
    expect(
      normalise({
        board: await getGuessBoard(gamesDb, eventId),
        anna: await getGuestGuess(gamesDb, eventId, guest("Anna Nowak").id),
        bartek: await getGuestGuess(gamesDb, eventId, guest("Bartek Kowalski").id),
        darek: await getGuestGuess(gamesDb, eventId, guest("Darek Zieliński").id),
      }),
    ).toMatchSnapshot();
  });

  it("f. questions: the ignoreDuplicates inserts return only the new rows", async () => {
    const list = await getQuestionList(gamesDb, eventId);
    expect(
      normalise({
        ...questionResults,
        listed: {
          count: list.questions.length,
          starterMissing: list.starterMissing,
          own: list.questions.filter((question) => question.text.startsWith("Parytet")),
        },
      }),
    ).toMatchSnapshot();
  });

  it("f. the pub quiz: the client's board and a guest's own state", async () => {
    expect(
      normalise({
        board: await getQuizBoard(gamesDb, eventId),
        anna: await getGuestQuiz(gamesDb, eventId, guest("Anna Nowak").id),
        celina: await getGuestQuiz(gamesDb, eventId, guest("Celina Wiśniewska").id),
      }),
    ).toMatchSnapshot();
  });

  it("f. AI topics: the bigint token sums and the cost estimate stay numbers", async () => {
    const usage = await getAiTopicUsage(gamesDb, eventId, "pl");
    expect(typeof usage.inputTokens).toBe("number");
    expect(usage.inputTokens).toBeGreaterThan(2 ** 31);
    expect(typeof usage.costNanoUsd).toBe("number");
    expect(
      normalise({
        attempts: topicResults,
        usage,
        guestQuota: await getGuestAiQuota(gamesDb, eventId, guest("Anna Nowak").id),
      }),
    ).toMatchSnapshot();
  });
});
