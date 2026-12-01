import type { DbClient } from "@/lib/postgres-client";
import { errorMessage, maybeOne, one, rpcVoid, sqlState } from "@/lib/sql";
import type { GuessBoardDto, GuessEnteredBy, GuestGuessDto } from "@/types";
import { toGuessBoard } from "./board";
import { guessMessages } from "./messages";
import { placeLimit } from "./place";

// Guesses of the raise amount (S-06, PRD FR-017..FR-020) of one event. Functions take the client and the event id as
// parameters (no `astro:*`), so they are tested against the local DB; every read and write is limited to that event
// (multi-tenant-events: guess.guest_id has no event-scoped foreign key, so every write checks the guest's event
// first). DB errors always throw; expected outcomes come back as status unions.
//
// Two sides, never mixed: the organizer reads everything (getGuessBoard: all guesses + the ranking) and may write
// any guest's guess at any time; a guest writes only their own guess, only while intake is open (submitGuestGuess →
// save_guest_guess(), atomic against a concurrent close), and reads only their own guess + the intake flag
// (getGuestGuess, folded into the guest's live state).
//
// guess-place: next to the amount a guess may carry the guest's prediction of their own final place (1 … number of
// guests). Saves take it as `place`: undefined = keep the stored prediction (phones still on the old page send only
// the amount), null = clear it, a number = set it (checked against the current number of guests).

// The Polish answers (older callers); routes use guessMessages(locals.locale).intakeClosed / .guestNotFound.
export const GUESS_INTAKE_CLOSED_MESSAGE = guessMessages("pl").intakeClosed;
export const GUESS_GUEST_NOT_FOUND_MESSAGE = guessMessages("pl").guestNotFound;

const FOREIGN_KEY_VIOLATION = "23503";

// place-out-of-range: the prediction is above the number of guests (maxPlace = the highest allowed now).
export type SaveGuessResult =
  { status: "saved" } | { status: "not-found" } | { status: "place-out-of-range"; maxPlace: number };
export type DeleteGuessResult = { status: "deleted" } | { status: "not-found" };
export type SubmitGuestGuessResult =
  | { status: "saved" }
  | { status: "closed" }
  | { status: "not-found" }
  | { status: "place-out-of-range"; maxPlace: number };

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

function toEnteredBy(value: string): GuessEnteredBy {
  return value === "organizer" ? "organizer" : "guest";
}

// The organizer's guesses page: every guest with their guess, who is missing, and the ranking once the correct
// amount is set (three small reads in parallel).
export async function getGuessBoard(db: DbClient, eventId: number): Promise<GuessBoardDto> {
  const [event, guests, guesses] = await Promise.all([
    db<{ guess_intake_open: boolean; correct_amount_grosze: number | null }[]>`
      select guess_intake_open, correct_amount_grosze from public.event where id = ${eventId}
    `
      .then(maybeOne)
      .catch((error: unknown) => fail("odczytać ustawień strzałów", errorMessage(error))),
    db<{ id: number; display_name: string; is_absent: boolean }[]>`
      select id, display_name, is_absent from public.guest where event_id = ${eventId}
    `.catch((error: unknown) => fail("odczytać listy gości", errorMessage(error))),
    db<{ guest_id: number; amount_grosze: number; predicted_place: number | null; entered_by: string }[]>`
      select guest_id, amount_grosze, predicted_place, entered_by from public.guess where event_id = ${eventId}
    `.catch((error: unknown) => fail("odczytać strzałów", errorMessage(error))),
  ]);
  return toGuessBoard({
    intakeOpen: event?.guess_intake_open ?? true,
    correctAmountGrosze: event?.correct_amount_grosze ?? null,
    guests: guests.map((row) => ({ id: row.id, displayName: row.display_name, isAbsent: row.is_absent })),
    guesses: guesses.map((row) => ({
      guestId: row.guest_id,
      amountGrosze: row.amount_grosze,
      predictedPlace: row.predicted_place,
      enteredBy: toEnteredBy(row.entered_by),
    })),
  });
}

// Opens or closes guess intake (FR-019). Closing waits for in-flight guest saves (they hold the event row FOR SHARE).
export async function setGuessIntakeOpen(db: DbClient, eventId: number, open: boolean): Promise<void> {
  await db`update public.event set guess_intake_open = ${open} where id = ${eventId}`.catch((error: unknown) =>
    fail(open ? "otworzyć przyjmowania strzałów" : "zamknąć przyjmowania strzałów", errorMessage(error)),
  );
}

// Sets (or clears, with null) the correct amount the ranking is measured from (FR-020).
export async function setCorrectAmount(db: DbClient, eventId: number, grosze: number | null): Promise<void> {
  await db`update public.event set correct_amount_grosze = ${grosze} where id = ${eventId}`.catch((error: unknown) =>
    fail("zapisać prawidłowej kwoty", errorMessage(error)),
  );
}

// How many guests the event has: the highest place anybody can predict (guess-place).
export async function countGuests(db: DbClient, eventId: number): Promise<number> {
  const counted = await db<{ count: number }[]>`select count(*) as count from public.guest where event_id = ${eventId}`
    .then(one)
    .catch((error: unknown) => fail("policzyć gości", errorMessage(error)));
  return counted.count;
}

// A prediction above the number of guests, or null when it fits (undefined and null always fit).
async function placeOutOfRange(
  db: DbClient,
  eventId: number,
  place: number | null | undefined,
): Promise<number | null> {
  if (place === undefined || place === null) {
    return null;
  }
  const maxPlace = placeLimit(await countGuests(db, eventId));
  return place > maxPlace ? maxPlace : null;
}

// Whether the guest belongs to the event (a guest of another event reads as unknown).
async function guestInEvent(db: DbClient, eventId: number, guestId: number): Promise<boolean> {
  const data = await db<{ id: number }[]>`
    select id from public.guest where id = ${guestId} and event_id = ${eventId}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać gościa", errorMessage(error)));
  return data !== null;
}

// The organizer types in or corrects a guest's guess (FR-018) — also after intake is closed — and, when `place` is
// given, their place prediction (null clears it; undefined keeps the stored one: the upsert names only its columns).
export async function saveGuessByOrganizer(
  db: DbClient,
  eventId: number,
  guestId: number,
  grosze: number,
  place?: number | null,
): Promise<SaveGuessResult> {
  if (!(await guestInEvent(db, eventId, guestId))) {
    return { status: "not-found" };
  }
  const maxPlace = await placeOutOfRange(db, eventId, place);
  if (maxPlace !== null) {
    return { status: "place-out-of-range", maxPlace };
  }
  const row = {
    guest_id: guestId,
    event_id: eventId,
    amount_grosze: grosze,
    entered_by: "organizer",
    updated_at: new Date().toISOString(),
    ...(place === undefined ? {} : { predicted_place: place }),
  };
  // The conflict update sets exactly the columns of the row (as the upsert did): the prediction only when given.
  const data = await db`
    insert into public.guess ${db(row)}
      on conflict (guest_id) do update set
        event_id = excluded.event_id,
        amount_grosze = excluded.amount_grosze,
        entered_by = excluded.entered_by,
        updated_at = excluded.updated_at
        ${place === undefined ? db`` : db`, predicted_place = excluded.predicted_place`}
  `.catch((error: unknown) => {
    // The guest deleted between the check and the write.
    if (sqlState(error) === FOREIGN_KEY_VIOLATION) {
      return { status: "not-found" } as const;
    }
    fail("zapisać strzału", errorMessage(error));
  });
  if ("status" in data) {
    return data;
  }
  return { status: "saved" };
}

// Removes a guest's guess (undoing a mistaken proxy entry). A guest without a guess is a no-op.
export async function deleteGuess(db: DbClient, eventId: number, guestId: number): Promise<DeleteGuessResult> {
  if (!(await guestInEvent(db, eventId, guestId))) {
    return { status: "not-found" };
  }
  await db`delete from public.guess where guest_id = ${guestId} and event_id = ${eventId}`.catch((error: unknown) =>
    fail("usunąć strzału", errorMessage(error)),
  );
  return { status: "deleted" };
}

// The guest's own save from the phone (FR-017): refused once intake is closed. With `place` (guess-place) the amount
// and the prediction are saved together (null clears it); without it the stored prediction stays.
export async function submitGuestGuess(
  db: DbClient,
  eventId: number,
  guestId: number,
  grosze: number,
  place?: number | null,
): Promise<SubmitGuestGuessResult> {
  const maxPlace = await placeOutOfRange(db, eventId, place);
  if (maxPlace !== null) {
    return { status: "place-out-of-range", maxPlace };
  }
  try {
    await (place === undefined
      ? rpcVoid(db, "save_guest_guess", { p_event_id: eventId, p_guest_id: guestId, p_amount_grosze: grosze })
      : rpcVoid(db, "save_guest_guess_with_place", {
          p_event_id: eventId,
          p_guest_id: guestId,
          p_amount_grosze: grosze,
          p_predicted_place: place,
        }));
  } catch (error) {
    switch (errorMessage(error)) {
      case "INTAKE_CLOSED":
        return { status: "closed" };
      case "GUEST_NOT_FOUND":
        return { status: "not-found" };
      default:
        fail("zapisać strzału", errorMessage(error));
    }
  }
  return { status: "saved" };
}

interface GuestGuessRow {
  event: { guess_intake_open: boolean };
  guess: { amount_grosze: number; predicted_place: number | null } | null;
}

// What the guest's phone may know: the intake flag, their OWN guess with their own place prediction (one query: the
// guest row with the event flag and the guess embedded) and the highest place they may predict (the number of guests,
// a head-only count in parallel). A guest deleted meanwhile reads as "closed, no guess".
export async function getGuestGuess(db: DbClient, eventId: number, guestId: number): Promise<GuestGuessDto> {
  // The embeds keep their shape: `event` (to-one, never null) and `guess` (one-to-one, null without a guess).
  const [data, guestCount] = await Promise.all([
    db<GuestGuessRow[]>`
      select json_build_object('guess_intake_open', e.guess_intake_open) as event,
             (select json_build_object('amount_grosze', q.amount_grosze, 'predicted_place', q.predicted_place)
                from public.guess q
                where q.guest_id = g.id) as guess
        from public.guest g
        join public.event e on e.id = g.event_id
        where g.id = ${guestId} and g.event_id = ${eventId}
    `
      .then(maybeOne)
      .catch((error: unknown) => fail("odczytać strzału", errorMessage(error))),
    countGuests(db, eventId),
  ]);
  const maxPlace = placeLimit(guestCount);
  if (!data) {
    return { intakeOpen: false, amountGrosze: null, predictedPlace: null, maxPlace };
  }
  return {
    intakeOpen: data.event.guess_intake_open,
    amountGrosze: data.guess?.amount_grosze ?? null,
    predictedPlace: data.guess?.predicted_place ?? null,
    maxPlace,
  };
}
