import type { Locale } from "@/lib/i18n/locale";
import { deniedIn } from "@/lib/questions/bounds";
import type { DbClient } from "@/lib/postgres-client";
import { secureRandom } from "@/lib/questions/draw";
import { errorMessage, rpcRows, rpcValue } from "@/lib/sql";
import type { AiTopicDto, AiTopicUsageDto, GuestAiQuotaDto, QuestionCategory } from "@/types";
import { estimateSpend } from "./cost";
import { AI_PROVIDER_TIMEOUT_MS, MAX_EVENT_TOPICS, MAX_GUEST_TOPICS, toGuestQuota, toUsage } from "./limits";
import type { AiTopicUsageRow } from "./limits";
import { aiTopicMessages } from "./messages";
import { pickCategory, pickTheme } from "./prompt";
import {
  AiProviderError,
  describeFailureForOrganizer,
  isAiFailureKind,
  type AiFailureKind,
  type AiGeneration,
  type AiTokenUsage,
  type AiTopicProvider,
} from "./provider";
import { sanitizeTopic } from "./sanitize";

// One AI topic generation end to end (S-08, PRD FR-016, NFR-005): reserve an attempt atomically against the limits
// (reserve_ai_topic), call the provider under a 9 s abort, clean and check the text, then mark the attempt. Only a
// topic that was marked "succeeded" reaches the person; every failure marks the attempt "failed", so it never
// consumes the limit (if even that write fails, the pending attempt expires after 60 s). Each finished attempt also
// records the model, the tokens the provider billed (ai-spend) and, when it failed, why. Functions take the client
// and the event id as parameters (no `astro:*`); attempts, limits and usage are per event (multi-tenant-events).
// DB errors throw, expected outcomes come back as status unions.

export interface GenerateTopicRequest {
  // null = the organizer (no personal limit).
  guestId: number | null;
  // null = „Wszystkie”: a random category.
  category: QuestionCategory | null;
  // The requester's language (i18n): the topic is written in it and checked against its content bounds. Default "pl".
  locale?: Locale;
}

export interface GenerateTopicOptions {
  random?: () => number;
  timeoutMs?: number;
  simulateFailure?: boolean;
  guestLimit?: number;
  eventLimit?: number;
}

export type GenerateTopicResult =
  | { status: "generated"; topic: AiTopicDto }
  | { status: "guest-limit" }
  | { status: "event-limit" }
  | { status: "busy" }
  | { status: "not-found" }
  | { status: "failed"; kind: AiFailureKind; httpStatus?: number };

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

type Reservation =
  { status: "reserved"; id: number } | Exclude<GenerateTopicResult, { status: "generated" | "failed" }>;

async function reserve(
  db: DbClient,
  eventId: number,
  guestId: number | null,
  category: QuestionCategory,
  guestLimit: number,
  eventLimit: number,
): Promise<Reservation> {
  try {
    const id = await rpcValue<number>(db, "reserve_ai_topic", {
      p_event_id: eventId,
      p_guest_id: guestId,
      p_category: category,
      p_guest_limit: guestLimit,
      p_event_limit: eventLimit,
    });
    return { status: "reserved", id };
  } catch (error) {
    switch (errorMessage(error)) {
      case "GUEST_LIMIT":
        return { status: "guest-limit" };
      case "EVENT_LIMIT":
        return { status: "event-limit" };
      case "GUEST_BUSY":
        return { status: "busy" };
      case "GUEST_NOT_FOUND":
      case "EVENT_NOT_FOUND":
        return { status: "not-found" };
      default:
        return fail("zarezerwować tematu AI", errorMessage(error));
    }
  }
}

interface AttemptOutcome {
  model: string | null;
  usage: AiTokenUsage | null;
  failure?: { kind: AiFailureKind; httpStatus?: number };
}

async function finish(
  db: DbClient,
  id: number,
  status: "succeeded" | "failed",
  outcome: AttemptOutcome,
): Promise<void> {
  const update = {
    status,
    finished_at: new Date().toISOString(),
    model: outcome.model,
    input_tokens: outcome.usage?.inputTokens ?? null,
    output_tokens: outcome.usage?.outputTokens ?? null,
    failure_kind: outcome.failure?.kind ?? null,
    http_status: outcome.failure?.httpStatus ?? null,
  };
  await db`update public.ai_topic set ${db(update)} where id = ${id} and status = 'pending'`.catch((error: unknown) =>
    fail("zapisać próby tematu AI", errorMessage(error)),
  );
}

// The provider call under our own deadline: aborts the request and rejects "timeout" even if the provider ignores
// the signal.
async function callWithDeadline(
  provider: AiTopicProvider,
  request: { category: QuestionCategory; theme: string; locale: Locale },
  timeoutMs: number,
  simulateFailure: boolean,
): Promise<AiGeneration> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new AiProviderError("timeout"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([provider.generate(request, { signal: controller.signal, simulateFailure }), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function asFailure(error: unknown): { kind: AiFailureKind; httpStatus?: number } {
  if (error instanceof AiProviderError) {
    return error.status === undefined ? { kind: error.kind } : { kind: error.kind, httpStatus: error.status };
  }
  return { kind: "unavailable" };
}

export async function generateTopic(
  db: DbClient,
  eventId: number,
  provider: AiTopicProvider,
  request: GenerateTopicRequest,
  options: GenerateTopicOptions = {},
): Promise<GenerateTopicResult> {
  if (!provider.ready) {
    return { status: "failed", kind: "not-configured" };
  }
  const random = options.random ?? secureRandom;
  const category = request.category ?? pickCategory(random);
  const theme = pickTheme(random);
  const locale = request.locale ?? "pl";

  const reservation = await reserve(
    db,
    eventId,
    request.guestId,
    category,
    options.guestLimit ?? MAX_GUEST_TOPICS,
    options.eventLimit ?? MAX_EVENT_TOPICS,
  );
  if (reservation.status !== "reserved") {
    return reservation;
  }

  let text: string;
  // Tokens of an answer that was billed even if it is unusable (empty or off-limits here, refusal or cut-off in the
  // provider).
  let usage: AiTokenUsage | null = null;
  try {
    const generation = await callWithDeadline(
      provider,
      { category, theme, locale },
      options.timeoutMs ?? AI_PROVIDER_TIMEOUT_MS,
      options.simulateFailure ?? false,
    );
    usage = generation.usage;
    const clean = sanitizeTopic(generation.text);
    if (clean === null) {
      throw new AiProviderError("empty");
    }
    if (deniedIn(clean, locale).length > 0) {
      throw new AiProviderError("off-limits");
    }
    text = clean;
  } catch (error) {
    const failure = asFailure(error);
    usage ??= error instanceof AiProviderError ? error.usage : null;
    // Best effort: an attempt left pending expires on its own and never counts.
    await finish(db, reservation.id, "failed", { model: provider.model, usage, failure }).catch(() => undefined);
    return { status: "failed", ...failure };
  }

  await finish(db, reservation.id, "succeeded", { model: provider.model, usage });
  return { status: "generated", topic: { category, text } };
}

async function readUsage(db: DbClient, eventId: number, guestId: number | null): Promise<AiTopicUsageRow> {
  const data = await rpcRows<AiTopicUsageRow>(db, "ai_topic_usage", { p_event_id: eventId, p_guest_id: guestId }).catch(
    (error: unknown) => fail("odczytać użycia tematów AI", errorMessage(error)),
  );
  return data.at(0) ?? { event_used: 0, event_failed: 0, guest_used: 0, guest_busy: false };
}

// The sums are bigint: the int8 converter gives them as numbers (cost.ts adds them up).
async function readTokens(
  db: DbClient,
  eventId: number,
): Promise<{ model: string | null; inputTokens: number; outputTokens: number }[]> {
  const data = await rpcRows<{ model: string | null; input_tokens: number; output_tokens: number }>(
    db,
    "ai_topic_tokens",
    { p_event_id: eventId },
  ).catch((error: unknown) => fail("odczytać tokenów tematów AI", errorMessage(error)));
  return data.map((row) => ({ model: row.model, inputTokens: row.input_tokens, outputTokens: row.output_tokens }));
}

// Why the latest finished attempt failed, for the organizer; null when it succeeded or nothing finished yet. A failed
// attempt without a kind expired while pending (the server was cut off mid-call) or predates the ai-spend migration.
async function readLastFailureHint(db: DbClient, eventId: number, locale: Locale): Promise<string | null> {
  const data = await db<{ status: string; failure_kind: string | null; http_status: number | null }[]>`
    select status, failure_kind, http_status from public.ai_topic
      where event_id = ${eventId} and status <> 'pending'
      order by finished_at desc nulls last, id desc
      limit 1
  `.catch((error: unknown) => fail("odczytać ostatniej próby tematu AI", errorMessage(error)));
  const last = data.at(0);
  if (last?.status !== "failed") {
    return null;
  }
  if (last.failure_kind === null) {
    return aiTopicMessages(locale).hintNotRecorded;
  }
  const kind = isAiFailureKind(last.failure_kind) ? last.failure_kind : "unavailable";
  return describeFailureForOrganizer(kind, last.http_status ?? undefined, locale);
}

// The evening's usage for the organizer: the counts, the billed tokens with the estimate, and the latest failure (its
// hint in `locale`).
export async function getAiTopicUsage(db: DbClient, eventId: number, locale: Locale = "pl"): Promise<AiTopicUsageDto> {
  const [row, tokens, lastFailureHint] = await Promise.all([
    readUsage(db, eventId, null),
    readTokens(db, eventId),
    readLastFailureHint(db, eventId, locale),
  ]);
  return toUsage(row, { ...estimateSpend(tokens), lastFailureHint });
}

// One guest's own quota (their phone).
export async function getGuestAiQuota(db: DbClient, eventId: number, guestId: number): Promise<GuestAiQuotaDto> {
  return toGuestQuota(await readUsage(db, eventId, guestId));
}
