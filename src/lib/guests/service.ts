import type { Database } from "@/db/database.types";
import { normalizeDiets, parseDietNote, type DietTag } from "@/lib/diets/rules";
import type { PgClient } from "@/lib/postgres-client";
import { errorMessage, maybeOne, rpcValue, sqlState } from "@/lib/sql";
import type { GuestDto, GuestGroupDto, GuestListDto, GuestRow } from "@/types";
import {
  displayNameKey,
  MAX_GUESTS,
  normalizeDisplayName,
  validateDisplayName,
  type DisplayNameProblem,
} from "./names";

// Guest list, inseparable groups and absences (PRD FR-001..FR-003) of one event. Functions take the client and the
// event id as parameters (no `astro:*`), so they are tested against the local DB; every read and write is limited to
// that event, so another event's ids behave like unknown ones (multi-tenant-events). DB errors always throw; expected
// outcomes (not found, duplicate name, group rules) come back as status unions.
//
// Group rules live in the database: create_guest_group() creates a group of 2–5 ungrouped guests atomically, and a
// trigger dissolves any group that drops below 2 members (e.g. when a member is deleted).

const UNIQUE_VIOLATION = "23505";
// guest-import-diets (S-23): the diet columns are health data — read here for the organizer's list only (never logged).

export type GuestColumns = Pick<GuestRow, "id" | "display_name" | "is_absent" | "group_id" | "diets" | "diet_note">;
type GuestUpdate = Database["public"]["Tables"]["guest"]["Update"];

const polishCollator = new Intl.Collator("pl");

export type AddGuestsResult =
  | { status: "added"; added: GuestDto[] }
  | { status: "duplicates"; names: string[] }
  | { status: "too-many"; limit: number; existing: number };

export type UpdateGuestResult =
  | { status: "updated"; guest: GuestDto }
  | { status: "not-found" }
  | { status: "duplicate" }
  | { status: "invalid"; reason: DisplayNameProblem | "note-too-long" };

export type DeleteGuestResult = { status: "deleted" } | { status: "not-found" };

export type CreateGroupResult =
  | { status: "created"; groupId: number }
  | { status: "invalid-size" }
  | { status: "not-found" }
  | { status: "already-grouped" };

export type DissolveGroupResult = { status: "dissolved" } | { status: "not-found" };

export interface GuestPatch {
  displayName?: string;
  isAbsent?: boolean;
  // guest-import-diets (S-23): the whole set of tags (unknown ones dropped) and the note (empty / null = none).
  diets?: readonly DietTag[];
  dietNote?: string | null;
}

// A guest to add: a name, or (import, S-23) a name with a diet and a note. Expected parsed already.
export interface NewGuestInput {
  name: string;
  diets?: readonly DietTag[];
  dietNote?: string | null;
}

function toGuestDto(row: GuestColumns): GuestDto {
  return {
    id: row.id,
    displayName: row.display_name,
    isAbsent: row.is_absent,
    groupId: row.group_id,
    diets: normalizeDiets(row.diets),
    dietNote: row.diet_note,
  };
}

function compareGuests(a: GuestDto, b: GuestDto): number {
  return polishCollator.compare(a.displayName, b.displayName) || a.id - b.id;
}

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

// Guests in Polish alphabetical order; groups derived from the members' group_id, ordered by their first member.
export async function getGuestList(db: PgClient, eventId: number): Promise<GuestListDto> {
  const data = await db<GuestColumns[]>`
    select id, display_name, is_absent, group_id, diets, diet_note from public.guest where event_id = ${eventId}
  `.catch((error: unknown) => fail("odczytać listy gości", errorMessage(error)));
  return toGuestList(data);
}

// The guest rows of one event → the list (shared with the temporary supabase reader, legacy-supabase.ts).
export function toGuestList(rows: readonly GuestColumns[]): GuestListDto {
  const guests = rows.map(toGuestDto).sort(compareGuests);

  const membersByGroup = new Map<number, number[]>();
  for (const guest of guests) {
    if (guest.groupId === null) {
      continue;
    }
    const members = membersByGroup.get(guest.groupId) ?? [];
    members.push(guest.id);
    membersByGroup.set(guest.groupId, members);
  }
  const groups: GuestGroupDto[] = [...membersByGroup].map(([id, memberIds]) => ({ id, memberIds }));

  return { guests, groups };
}

// Names that are already on the list or repeated within `names` (compared like the unique index).
function findDuplicates(names: readonly string[], existingNames: readonly string[]): string[] {
  const taken = new Set(existingNames.map(displayNameKey));
  const duplicates: string[] = [];
  for (const name of names) {
    const key = displayNameKey(name);
    if (taken.has(key)) {
      duplicates.push(name);
    }
    taken.add(key);
  }
  return duplicates;
}

async function readAllNames(db: PgClient, eventId: number): Promise<string[]> {
  const data = await db<{ display_name: string }[]>`
    select display_name from public.guest where event_id = ${eventId}
  `.catch((error: unknown) => fail("odczytać listy gości", errorMessage(error)));
  return data.map((row) => row.display_name);
}

// Adds guests all-or-nothing (one insert). Expects names already parsed (parseGuestList / parseGuestImport); an invalid
// name or note is a caller bug.
export async function addGuests(
  db: PgClient,
  eventId: number,
  guests: readonly (string | NewGuestInput)[],
): Promise<AddGuestsResult> {
  const inputs = guests.map((guest) => (typeof guest === "string" ? { name: guest } : guest));
  const normalized = inputs.map((input) => normalizeDisplayName(input.name));
  const invalid = normalized.find((name) => validateDisplayName(name) !== null);
  if (invalid !== undefined) {
    throw new TypeError(`Nieprawidłowa nazwa gościa: „${invalid}”`);
  }
  const notes = inputs.map((input) => parseDietNote(input.dietNote));
  if (notes.some((note) => !note.ok)) {
    throw new TypeError("Za długie uwagi gościa.");
  }
  if (normalized.length === 0) {
    return { status: "added", added: [] };
  }

  const existingNames = await readAllNames(db, eventId);
  const duplicates = findDuplicates(normalized, existingNames);
  if (duplicates.length > 0) {
    return { status: "duplicates", names: duplicates };
  }
  if (existingNames.length + normalized.length > MAX_GUESTS) {
    return { status: "too-many", limit: MAX_GUESTS, existing: existingNames.length };
  }

  const rows = normalized.map((display_name, index) => {
    const note = notes[index];
    return {
      event_id: eventId,
      display_name,
      diets: normalizeDiets(inputs[index].diets ?? []),
      diet_note: note.ok ? note.note : null,
    };
  });
  const data = await db<GuestColumns[]>`
    insert into public.guest ${db(rows, "event_id", "display_name", "diets", "diet_note")}
    returning id, display_name, is_absent, group_id, diets, diet_note
  `.catch((error: unknown) => {
    // Someone added the same name in the meantime: the unique index is the backstop.
    if (sqlState(error) === UNIQUE_VIOLATION) {
      return { status: "raced" } as const;
    }
    fail("dodać gości", errorMessage(error));
  });
  if ("status" in data) {
    const raced = findDuplicates(normalized, await readAllNames(db, eventId));
    return { status: "duplicates", names: raced.length > 0 ? raced : normalized };
  }
  return { status: "added", added: data.map(toGuestDto).sort(compareGuests) };
}

// Renames, marks a guest absent/present and/or sets their diet (S-23). Group membership is never changed here.
export async function updateGuest(
  db: PgClient,
  eventId: number,
  id: number,
  patch: GuestPatch,
): Promise<UpdateGuestResult> {
  const update: GuestUpdate = {};
  if (patch.displayName !== undefined) {
    const name = normalizeDisplayName(patch.displayName);
    const problem = validateDisplayName(name);
    if (problem) {
      return { status: "invalid", reason: problem };
    }
    update.display_name = name;
  }
  if (patch.isAbsent !== undefined) {
    update.is_absent = patch.isAbsent;
  }
  if (patch.diets !== undefined) {
    update.diets = normalizeDiets(patch.diets);
  }
  if (patch.dietNote !== undefined) {
    const note = parseDietNote(patch.dietNote);
    if (!note.ok) {
      return { status: "invalid", reason: "note-too-long" };
    }
    update.diet_note = note.note;
  }

  const query =
    Object.keys(update).length > 0
      ? db<GuestColumns[]>`
          update public.guest set ${db(update)}
            where id = ${id} and event_id = ${eventId}
            returning id, display_name, is_absent, group_id, diets, diet_note
        `
      : db<GuestColumns[]>`
          select id, display_name, is_absent, group_id, diets, diet_note
            from public.guest
            where id = ${id} and event_id = ${eventId}
        `;
  const data = await query.then(maybeOne).catch((error: unknown) => {
    if (sqlState(error) === UNIQUE_VIOLATION) {
      return { status: "duplicate" } as const;
    }
    fail("zmienić gościa", errorMessage(error));
  });
  if (data && "status" in data) {
    return data;
  }
  return data ? { status: "updated", guest: toGuestDto(data) } : { status: "not-found" };
}

// Deletes a guest. If that leaves their group with fewer than 2 members, the DB dissolves the group; their name leaves
// every published snapshot and the TV (guest-erasure). Through the DB function delete_guest, which takes the event's
// seating lock (3003, event) before the guest row — the order of the reset and the retention purge, so a delete during
// a reset queues instead of deadlocking (review2-fixes). Another event's guest or an unknown id → not-found.
export async function deleteGuest(db: PgClient, eventId: number, id: number): Promise<DeleteGuestResult> {
  const data = await rpcValue<boolean | null>(db, "delete_guest", { p_event_id: eventId, p_guest_id: id }).catch(
    (error: unknown) => fail("usunąć gościa", errorMessage(error)),
  );
  return data ? { status: "deleted" } : { status: "not-found" };
}

const GROUP_ERRORS: Record<string, CreateGroupResult> = {
  GROUP_SIZE: { status: "invalid-size" },
  GUEST_NOT_FOUND: { status: "not-found" },
  GUEST_ALREADY_GROUPED: { status: "already-grouped" },
};

// Creates an inseparable group of 2–5 existing guests who are not in a group yet (repeated ids count once).
export async function createGroup(
  db: PgClient,
  eventId: number,
  guestIds: readonly number[],
): Promise<CreateGroupResult> {
  let data: number;
  try {
    data = await rpcValue<number>(db, "create_guest_group", { p_event_id: eventId, p_guest_ids: [...guestIds] });
  } catch (error) {
    const message = errorMessage(error);
    const known = Object.hasOwn(GROUP_ERRORS, message) ? GROUP_ERRORS[message] : undefined;
    if (known) {
      return known;
    }
    fail("utworzyć grupy", message);
  }
  return { status: "created", groupId: data };
}

// Dissolves a group: its members stay on the list without a group.
export async function dissolveGroup(db: PgClient, eventId: number, groupId: number): Promise<DissolveGroupResult> {
  const data = await db`
    delete from public.guest_group where id = ${groupId} and event_id = ${eventId} returning id
  `.catch((error: unknown) => fail("rozwiązać grupy", errorMessage(error)));
  return data.length > 0 ? { status: "dissolved" } : { status: "not-found" };
}
