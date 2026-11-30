import type { PgClient } from "@/lib/postgres-client";
import { errorMessage, maybeOne, rpcValue } from "@/lib/sql";
import type { EventModulesDto } from "@/types";
import {
  enableProblem,
  isModuleActive,
  isPaidModule,
  MODULE_KEYS,
  withModule,
  type ModuleKey,
  type ModuleSets,
} from "./rules";

// Event modules in the database (event-modules, S-17). Every read and write is filtered by the event (and, for the
// venue, by the restaurant the panel guard opened); a template (is_template) is never a module-carrying event. DB errors
// throw.

interface ModuleRow {
  modules_available: string[];
  modules_enabled: string[];
  modules_unlocked: string[];
}

function fail(what: string, error: unknown): never {
  throw new Error(`Moduły wydarzenia (${what}): ${errorMessage(error)}`);
}

export function moduleSetsOf(row: ModuleRow): ModuleSets {
  return { available: row.modules_available, enabled: row.modules_enabled, unlocked: row.modules_unlocked };
}

export function toEventModulesDto(sets: ModuleSets): EventModulesDto {
  return {
    modules: MODULE_KEYS.map((key) => ({
      key,
      available: sets.available.includes(key),
      enabled: sets.enabled.includes(key),
      paid: isPaidModule(key),
      unlocked: sets.unlocked.includes(key),
      active: isModuleActive(sets, key),
    })),
  };
}

async function readSets(db: PgClient, eventId: number, restaurantId?: number): Promise<ModuleSets | null> {
  const data = await db<ModuleRow[]>`
    select modules_available, modules_enabled, modules_unlocked
      from public.event
      where id = ${eventId}
        and is_template = false
        ${restaurantId === undefined ? db`` : db`and restaurant_id = ${restaurantId}`}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczyt", error));
  return data ? moduleSetsOf(data) : null;
}

export async function getEventModules(db: PgClient, eventId: number): Promise<EventModulesDto | null> {
  const sets = await readSets(db, eventId);
  return sets ? toEventModulesDto(sets) : null;
}

export type SetModuleResult =
  { status: "updated"; modules: EventModulesDto } | { status: "unavailable" | "locked" | "not-found" };

// The client's switch (organizer route; staff through the dispatcher while „Lokal prowadzi” is on): only an available,
// free-or-unlocked module goes on; switching off always works and deletes nothing.
export async function setModuleEnabled(
  db: PgClient,
  eventId: number,
  key: ModuleKey,
  enabled: boolean,
): Promise<SetModuleResult> {
  const sets = await readSets(db, eventId);
  if (!sets) {
    return { status: "not-found" };
  }
  if (enabled) {
    const problem = enableProblem(sets, key);
    if (problem) {
      return { status: problem };
    }
  }
  const next = { ...sets, enabled: withModule(sets.enabled, key, enabled) };
  await db`
    update public.event set modules_enabled = ${next.enabled} where id = ${eventId} and is_template = false
  `.catch((error: unknown) => fail("włączenie", error));
  return { status: "updated", modules: toEventModulesDto(next) };
}

// The venue's offer (owners and managers; never gated by the lead switch). Withdrawing keeps the client's choice, so
// offering the module again brings it back as the client left it.
export async function setModuleAvailable(
  db: PgClient,
  restaurantId: number,
  eventId: number,
  key: ModuleKey,
  available: boolean,
): Promise<SetModuleResult> {
  const sets = await readSets(db, eventId, restaurantId);
  if (!sets) {
    return { status: "not-found" };
  }
  const next = { ...sets, available: withModule(sets.available, key, available) };
  await db`
    update public.event
      set modules_available = ${next.available}
      where id = ${eventId} and restaurant_id = ${restaurantId} and is_template = false
  `.catch((error: unknown) => fail("dostępność", error));
  return { status: "updated", modules: toEventModulesDto(next) };
}

export type UnlockResult = { status: "changed" | "unchanged"; modules: EventModulesDto } | { status: "not-found" };

// The platform administrator's unlock (or lock again) of a paid module: the DB function accepts it only inside a live
// support visit of this login session to the event's restaurant and logs it for the owner.
export async function unlockEventModule(
  db: PgClient,
  sessionId: number,
  eventId: number,
  key: ModuleKey,
  unlocked: boolean,
): Promise<UnlockResult> {
  const data = await rpcValue<string | null>(db, "set_event_module_unlock", {
    p_session_id: sessionId,
    p_event_id: eventId,
    p_module: key,
    p_unlocked: unlocked,
  }).catch((error: unknown) => fail("odblokowanie", error));
  if (data !== "changed" && data !== "unchanged") {
    return { status: "not-found" };
  }
  const modules = await getEventModules(db, eventId);
  return modules ? { status: data, modules } : { status: "not-found" };
}
