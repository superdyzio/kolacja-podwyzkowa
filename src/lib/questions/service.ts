import type { PgClient } from "@/lib/postgres-client";
import { errorMessage, maybeOne, sqlState } from "@/lib/sql";
import type { QuestionCategory, QuestionDto, QuestionListDto, QuestionRow } from "@/types";
import { isQuestionCategory, QUESTION_CATEGORIES } from "./categories";
import { pickQuestion, secureRandom } from "./draw";
import { questionMessages } from "./messages";
import { starterQuestionRows } from "./seed";
import {
  MAX_QUESTIONS,
  normalizeQuestionText,
  questionKey,
  validateQuestionText,
  type QuestionTextProblem,
} from "./text";

// The event's question base and the draw (S-07, PRD FR-014, FR-015). Functions take the client and the event id
// (multi-tenant-events: every read and write is limited to that event) as parameters (no `astro:*`), so they are
// tested against the local DB. DB errors always throw; expected outcomes (not found,
// duplicate, limits) come back as status unions.
//
// Every insert is one "on conflict (event_id, text_key) do nothing" upsert: text_key = lower(text) is unique per
// event across categories, so pastes and the starter load are idempotent, and what was added is counted from the
// rows the insert returned (never from a pre-check that a concurrent request could have made stale).

// Polish; routes use questionMessages(locals.locale).notFound / .duplicate.
export const QUESTION_NOT_FOUND_MESSAGE = questionMessages("pl").notFound;
export const QUESTION_DUPLICATE_MESSAGE = questionMessages("pl").duplicate;

const UNIQUE_VIOLATION = "23505";

type QuestionColumns = Pick<QuestionRow, "id" | "category" | "text">;

export type AddQuestionsResult =
  | { status: "added"; added: QuestionDto[]; duplicates: string[] }
  | { status: "too-many"; limit: number; existing: number };

export type UpdateQuestionResult =
  | { status: "updated"; question: QuestionDto }
  | { status: "not-found" }
  | { status: "duplicate" }
  | { status: "invalid"; reason: QuestionTextProblem };

export type DeleteQuestionResult = { status: "deleted" } | { status: "not-found" };

export interface QuestionPatch {
  text?: string;
  category?: QuestionCategory;
}

export interface DrawRequest {
  // null = every category.
  category: QuestionCategory | null;
  // Ids this person drew lately, oldest first (see pickQuestion).
  recent: readonly number[];
}

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

function toQuestionDto(row: QuestionColumns): QuestionDto {
  if (!isQuestionCategory(row.category)) {
    throw new Error(`Nieznana kategoria pytania: ${row.category}`);
  }
  return { id: row.id, category: row.category, text: row.text };
}

function compareQuestions(a: QuestionDto, b: QuestionDto): number {
  return QUESTION_CATEGORIES.indexOf(a.category) - QUESTION_CATEGORIES.indexOf(b.category) || a.id - b.id;
}

// Starter questions whose text is not in the base (in any category).
function countStarterMissing(questions: readonly QuestionDto[]): number {
  const keys = new Set(questions.map((question) => questionKey(question.text)));
  return starterQuestionRows().filter((row) => !keys.has(questionKey(row.text))).length;
}

// The whole base: category order, then by id (the starter base keeps its list order).
export async function getQuestionList(db: PgClient, eventId: number): Promise<QuestionListDto> {
  const data = await db<QuestionColumns[]>`
    select id, category, text from public.question where event_id = ${eventId}
  `.catch((error: unknown) => fail("odczytać bazy pytań", errorMessage(error)));
  const questions = data.map(toQuestionDto).sort(compareQuestions);
  return { questions, starterMissing: countStarterMissing(questions) };
}

// Adds questions to one category. Expects texts already parsed (parseQuestionPaste); an invalid text is a caller bug.
// Texts already in the base (any category, any letter case) are reported as duplicates. Refuses everything when the
// base would grow past `limit` (a parameter only so tests can reach the boundary).
export async function addQuestions(
  db: PgClient,
  eventId: number,
  category: QuestionCategory,
  texts: readonly string[],
  limit: number = MAX_QUESTIONS,
): Promise<AddQuestionsResult> {
  const invalid = texts.find((text) => normalizeQuestionText(text) !== text || validateQuestionText(text) !== null);
  if (invalid !== undefined) {
    throw new TypeError(`Nieprawidłowe pytanie: „${invalid}”`);
  }
  if (texts.length === 0) {
    return { status: "added", added: [], duplicates: [] };
  }

  const existing = await db<{ text: string }[]>`
    select text from public.question where event_id = ${eventId}
  `.catch((error: unknown) => fail("odczytać bazy pytań", errorMessage(error)));
  const taken = new Set(existing.map((row) => questionKey(row.text)));
  const duplicates: string[] = [];
  const fresh: string[] = [];
  for (const text of texts) {
    const key = questionKey(text);
    if (taken.has(key)) {
      duplicates.push(text);
    } else {
      taken.add(key);
      fresh.push(text);
    }
  }
  if (existing.length + fresh.length > limit) {
    return { status: "too-many", limit, existing: existing.length };
  }
  if (fresh.length === 0) {
    return { status: "added", added: [], duplicates };
  }

  const rows = fresh.map((text) => ({ event_id: eventId, category, text }));
  // `do nothing … returning` gives only the rows it inserted (what the ignoreDuplicates upsert returned).
  const data = await db<QuestionColumns[]>`
    insert into public.question ${db(rows, "event_id", "category", "text")}
    on conflict (event_id, text_key) do nothing
    returning id, category, text
  `.catch((error: unknown) => fail("dodać pytań", errorMessage(error)));
  const added = data.map(toQuestionDto).sort((a, b) => a.id - b.id);
  // Someone added the same text in the meantime: the insert skipped it.
  const addedKeys = new Set(added.map((question) => questionKey(question.text)));
  const raced = fresh.filter((text) => !addedKeys.has(questionKey(text)));
  return { status: "added", added, duplicates: [...duplicates, ...raced] };
}

// Changes a question's text and/or category.
export async function updateQuestion(
  db: PgClient,
  eventId: number,
  id: number,
  patch: QuestionPatch,
): Promise<UpdateQuestionResult> {
  const update: { text?: string; category?: QuestionCategory } = {};
  if (patch.text !== undefined) {
    const text = normalizeQuestionText(patch.text);
    const problem = validateQuestionText(text);
    if (problem) {
      return { status: "invalid", reason: problem };
    }
    update.text = text;
  }
  if (patch.category !== undefined) {
    update.category = patch.category;
  }

  const query =
    Object.keys(update).length > 0
      ? db<QuestionColumns[]>`
          update public.question set ${db(update)}
            where id = ${id} and event_id = ${eventId}
            returning id, category, text
        `
      : db<QuestionColumns[]>`
          select id, category, text from public.question where id = ${id} and event_id = ${eventId}
        `;
  const data = await query.then(maybeOne).catch((error: unknown) => {
    if (sqlState(error) === UNIQUE_VIOLATION) {
      return { status: "duplicate" } as const;
    }
    fail("zmienić pytania", errorMessage(error));
  });
  if (data && "status" in data) {
    return data;
  }
  return data ? { status: "updated", question: toQuestionDto(data) } : { status: "not-found" };
}

export async function deleteQuestion(db: PgClient, eventId: number, id: number): Promise<DeleteQuestionResult> {
  const data = await db<{ id: number }[]>`
    delete from public.question where id = ${id} and event_id = ${eventId} returning id
  `.catch((error: unknown) => fail("usunąć pytania", errorMessage(error)));
  return data.length > 0 ? { status: "deleted" } : { status: "not-found" };
}

// Adds every starter question that is not in the base yet (by text, in any category). Idempotent; never limited by
// MAX_QUESTIONS (the starter base is small and known).
export async function loadStarterQuestions(db: PgClient, eventId: number): Promise<{ added: number }> {
  const rows = starterQuestionRows().map((row) => ({ event_id: eventId, category: row.category, text: row.text }));
  // `do nothing … returning` gives only the rows it inserted (what the ignoreDuplicates upsert returned).
  const added = await db`
    insert into public.question ${db(rows, "event_id", "category", "text")}
    on conflict (event_id, text_key) do nothing
    returning id
  `.catch((error: unknown) => fail("wczytać bazy startowej pytań", errorMessage(error)));
  return { added: added.length };
}

// Draws one question of the category (or of all), avoiding the drawer's recent ones; null when there is none.
// The result goes only to whoever asked: nothing is stored.
export async function drawQuestion(
  db: PgClient,
  eventId: number,
  { category, recent }: DrawRequest,
  random: () => number = secureRandom,
): Promise<QuestionDto | null> {
  const data = await db<QuestionColumns[]>`
    select id, category, text from public.question
      where event_id = ${eventId} ${category ? db`and category = ${category}` : db``}
  `.catch((error: unknown) => fail("wylosować pytania", errorMessage(error)));
  return pickQuestion(data.map(toQuestionDto), recent, random);
}
