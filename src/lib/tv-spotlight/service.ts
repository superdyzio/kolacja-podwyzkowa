import { secureRandom } from "@/lib/questions/draw";
import { getTvQuiz, getTvQuizVersion } from "@/lib/quiz/service";
import { getSeatingVersion, getTvSeating } from "@/lib/seating/service";
import type { DbClient } from "@/lib/postgres-client";
import { errorMessage, maybeOne, one } from "@/lib/sql";
import type { TvScreenDto, TvSpotlightDto } from "@/types";
import { pickPerson } from "./draw";
import { isTvSpotlightKind, normalizeSpotlightText, tvScreenVersion } from "./rules";

// What the organizer shows on the TV over the seating (tv-spotlight) of one event. Functions take the client and the
// event id as parameters (no `astro:*`), so they are tested against the local DB; every read and write is limited to
// that event (multi-tenant-events). DB errors always throw.
//
// public.tv_spotlight: every show inserts a new row and then deletes the older ones, hiding deletes them all; readers
// take the newest row. Its id is the last part of the TV polling token, so every show is a new version for the TV.
// guest-erasure: a „person” row names its guest (guest_id), so deleting the guest deletes the row (foreign key cascade)
// and the TV drops the name on its next poll.

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

interface SpotlightRow {
  id: number;
  spotlight: TvSpotlightDto;
}

async function newestRow(db: DbClient, eventId: number): Promise<SpotlightRow | null> {
  const data = await db<{ id: number; kind: string; text: string; shown_at: string }[]>`
    select id, kind, text, shown_at
      from public.tv_spotlight
      where event_id = ${eventId}
      order by id desc
      limit 1
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać ekranu TV", errorMessage(error)));
  if (!data) {
    return null;
  }
  if (!isTvSpotlightKind(data.kind)) {
    fail("odczytać ekranu TV", `nieznany rodzaj ${data.kind}`);
  }
  return { id: data.id, spotlight: { kind: data.kind, text: data.text, shownAt: data.shown_at } };
}

async function newestId(db: DbClient, eventId: number): Promise<number | null> {
  const data = await db<{ id: number }[]>`
    select id from public.tv_spotlight where event_id = ${eventId} order by id desc limit 1
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać ekranu TV", errorMessage(error)));
  return data?.id ?? null;
}

// What is on the TV now (null = the plan).
export async function getTvSpotlight(db: DbClient, eventId: number): Promise<TvSpotlightDto | null> {
  return (await newestRow(db, eventId))?.spotlight ?? null;
}

async function show(
  db: DbClient,
  eventId: number,
  kind: TvSpotlightDto["kind"],
  text: string,
  guestId: number | null = null,
): Promise<TvSpotlightDto> {
  const shown = (error: unknown) => fail("pokazać na TV", errorMessage(error));
  const data = await db<{ id: number; shown_at: string }[]>`
    insert into public.tv_spotlight (event_id, kind, text, guest_id)
      values (${eventId}, ${kind}, ${text}, ${guestId})
      returning id, shown_at
  `
    .then(one)
    .catch(shown);
  await db`delete from public.tv_spotlight where event_id = ${eventId} and id < ${data.id}`.catch(shown);
  return { kind, text, shownAt: data.shown_at };
}

export type ShowOnTvResult = { status: "shown"; spotlight: TvSpotlightDto } | { status: "invalid" };

// The organizer sends a question or an AI topic to the TV; it stays there until hidden or replaced.
export async function showOnTv(
  db: DbClient,
  eventId: number,
  kind: "question" | "topic",
  rawText: string,
): Promise<ShowOnTvResult> {
  const text = normalizeSpotlightText(rawText);
  if (text === null) {
    return { status: "invalid" };
  }
  return { status: "shown", spotlight: await show(db, eventId, kind, text) };
}

export type DrawPersonResult = { status: "shown"; spotlight: TvSpotlightDto } | { status: "nobody" };

// Draws one PRESENT guest (CSPRNG) and puts their name on the TV; never the person on the TV right now unless they
// are the only one present.
export async function drawPersonOnTv(db: DbClient, eventId: number): Promise<DrawPersonResult> {
  const [guests, current] = await Promise.all([
    db<{ id: number; display_name: string }[]>`
      select id, display_name from public.guest where event_id = ${eventId} and is_absent = false order by id
    `.catch((error: unknown) => fail("odczytać listy gości", errorMessage(error))),
    newestRow(db, eventId),
  ]);
  const shownName = current?.spotlight.kind === "person" ? current.spotlight.text : null;
  const name = pickPerson(
    guests.map((guest) => guest.display_name),
    shownName,
    secureRandom,
  );
  // Display names are unique per event, so the name picks exactly one guest.
  const guest = name === null ? undefined : guests.find((row) => row.display_name === name);
  if (name === null || !guest) {
    return { status: "nobody" };
  }
  return { status: "shown", spotlight: await show(db, eventId, "person", name, guest.id) };
}

// Back to the plan. own-postgres: ported with area b (the reset calls it); the error carries the message only.
export async function hideTvSpotlight(db: DbClient, eventId: number): Promise<void> {
  await db`delete from public.tv_spotlight where event_id = ${eventId}`.catch((error: unknown) =>
    fail("schować z TV", errorMessage(error)),
  );
}

// Everything the TV shows (the TV page and its poll use this one function, so their versions match).
// event-modules (S-17): with „Pokaż na TV” off (`spotlightOn` false) the TV shows no spotlight and the token's last part
// is 0, so the TV drops it on its next poll; the row stays and comes back when the module is on again.
// pub-quiz (S-28): with the quiz module on (`quizOn`) a running quiz rides along with its own token part; without a
// run, or with the module off, the TV shows none and the token keeps its 3 parts.
export async function getTvScreen(
  db: DbClient,
  eventId: number,
  spotlightOn = true,
  quizOn = false,
): Promise<TvScreenDto> {
  const [seating, current, quiz] = await Promise.all([
    getTvSeating(db, eventId),
    spotlightOn ? newestRow(db, eventId) : Promise.resolve(null),
    quizOn ? getTvQuiz(db, eventId) : Promise.resolve(null),
  ]);
  return {
    ...seating,
    version: tvScreenVersion(seating.version, current?.id ?? null, quiz?.version),
    spotlight: current?.spotlight ?? null,
    quiz: quiz?.quiz ?? null,
  };
}

// The TV polling token without reading the seating (the 204 path): three tiny queries in parallel (four with the
// quiz on).
export async function getTvScreenVersion(
  db: DbClient,
  eventId: number,
  spotlightOn = true,
  quizOn = false,
): Promise<string> {
  const [seatingVersion, spotlightId, quizVersion] = await Promise.all([
    getSeatingVersion(db, eventId),
    spotlightOn ? newestId(db, eventId) : Promise.resolve(null),
    quizOn ? getTvQuizVersion(db, eventId) : Promise.resolve(null),
  ]);
  return tvScreenVersion(seatingVersion, spotlightId, quizVersion ?? undefined);
}
