import { normalizeDisplayName } from "@/lib/guests/names";
import { getAvailableMenu } from "@/lib/menu/service";
import { findMenuItem, isMenuCourse } from "@/lib/menu/rules";
import type { PgClient } from "@/lib/postgres-client";
import { errorMessage, maybeOne, one, rpcValue, rpcVoid } from "@/lib/sql";
import type { GuestRsvpDto, MenuCourse, RsvpBoardDto, RsvpOptionDto } from "@/types";
import { rsvpBoard, toGuestRsvp, type KitchenRsvpRows, type RsvpGuestSource } from "./rules";

// The guests' RSVP of one event (guest-rsvp-menu, S-25; FR-039, US-07). Every function takes the client and the
// event id (NFR-012); a guest of another event is an unknown guest. DB errors always throw; expected outcomes come
// back as status unions. Answers are written only by the DB function save_guest_rsvp (attendance =
// guest.is_absent, written first; the dish among the options the event's menu offers; the deadline for guests).

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

// The chosen dish's catalog item, joined as dish_name / dish_course (both null without one).
function dishOf(name: string | null, course: string | null): { name: string; course: MenuCourse } | null {
  return name !== null && course !== null && isMenuCourse(course) ? { name, course } : null;
}

// An answer row with its dish (the catalog item joined by the composite foreign key, like the old embed).
export interface RsvpAnswerRow {
  guest_id: number;
  answered_by: string;
  answered_at: string;
  dish_name: string | null;
  dish_course: string | null;
}

// The guest's own RSVP for the phone (null while RSVP is off): one RPC, on both poll paths.
export async function getGuestRsvp(db: PgClient, eventId: number, guestId: number): Promise<GuestRsvpDto | null> {
  const data = await rpcValue(db, "guest_rsvp_state", { p_event_id: eventId, p_guest_id: guestId }).catch(
    (error: unknown) => fail("odczytać potwierdzenia", errorMessage(error)),
  );
  return toGuestRsvp(data);
}

export type SaveRsvpResult =
  { status: "saved" } | { status: "closed" } | { status: "not-offered" } | { status: "not-found" };

async function saveRsvp(
  db: PgClient,
  eventId: number,
  guestId: number,
  attending: boolean | null,
  dish: string | null,
  by: "guest" | "organizer",
): Promise<SaveRsvpResult> {
  // A dish belongs to a „yes” only; a blank one is none.
  const name = attending === true && dish !== null ? normalizeDisplayName(dish) : "";
  try {
    await rpcVoid(db, "save_guest_rsvp", {
      p_event_id: eventId,
      p_guest_id: guestId,
      p_attending: attending,
      p_dish: name === "" ? null : name,
      p_by: by,
    });
  } catch (error) {
    const message = errorMessage(error);
    if (message.includes("RSVP_CLOSED")) {
      return { status: "closed" };
    }
    if (message.includes("DISH_NOT_OFFERED")) {
      return { status: "not-offered" };
    }
    if (message.includes("GUEST_NOT_FOUND") || message.includes("EVENT_NOT_FOUND")) {
      return { status: "not-found" };
    }
    fail("zapisać potwierdzenia", message);
  }
  return { status: "saved" };
}

// The guest's own answer on their link: only while RSVP is on and before the deadline (checked in the DB, atomically).
export function submitGuestRsvp(
  db: PgClient,
  eventId: number,
  guestId: number,
  attending: boolean,
  dish: string | null,
): Promise<SaveRsvpResult> {
  return saveRsvp(db, eventId, guestId, attending, dish, "guest");
}

// The client's (or the staff's) answer for a guest, at any time; null = „no answer” (the answer removed, present).
export async function saveRsvpByOrganizer(
  db: PgClient,
  eventId: number,
  guestId: number,
  attending: boolean | null,
  dish: string | null,
): Promise<Exclude<SaveRsvpResult, { status: "closed" }>> {
  const result = await saveRsvp(db, eventId, guestId, attending, dish, "organizer");
  return result.status === "closed" ? { status: "not-found" } : result;
}

// Every guest of the event with their answer (two reads): what the board, its counts and the move to the orders work on.
export async function readRsvpGuestSources(db: PgClient, eventId: number): Promise<RsvpGuestSource[]> {
  const [guests, answers] = await Promise.all([
    db<{ id: number; display_name: string; is_absent: boolean }[]>`
      select id, display_name, is_absent from public.guest where event_id = ${eventId}
    `.catch((error: unknown) => fail("odczytać gości", errorMessage(error))),
    db<(RsvpAnswerRow & { menu_item_id: number | null })[]>`
      select r.guest_id, r.answered_by, r.answered_at, r.menu_item_id, m.name as dish_name, m.course as dish_course
        from public.guest_rsvp r
        left join public.menu_item m on m.restaurant_id = r.restaurant_id and m.id = r.menu_item_id
        where r.event_id = ${eventId}
    `.catch((error: unknown) => fail("odczytać odpowiedzi gości", errorMessage(error))),
  ]);
  const answerOf = new Map(answers.map((row) => [row.guest_id, row]));
  return guests.map((guest) => {
    const row = answerOf.get(guest.id);
    return {
      id: guest.id,
      displayName: guest.display_name,
      absent: guest.is_absent,
      answer: row
        ? {
            answeredBy: row.answered_by,
            answeredAt: row.answered_at,
            dish: dishOf(row.dish_name, row.dish_course),
            menuItemId: row.menu_item_id,
          }
        : null,
    };
  });
}

// The client's (and the staff's) whole view: the deadline, the options (and whether the menu still offers them), what
// may be chosen, the counts and every guest's answer. Null for an unknown event or a template.
export async function getRsvpBoard(db: PgClient, eventId: number, now: Date): Promise<RsvpBoardDto | null> {
  const [event, options, sources, available] = await Promise.all([
    db<{ rsvp_deadline: string | null; event_date: string; guest_access_enabled: boolean }[]>`
      select rsvp_deadline, event_date, guest_access_enabled
        from public.event
        where id = ${eventId} and is_template = false
    `
      .then(maybeOne)
      .catch((error: unknown) => fail("odczytać potwierdzeń", errorMessage(error))),
    db<{ dish_name: string; dish_course: string }[]>`
      select m.name as dish_name, m.course as dish_course
        from public.event_rsvp_option o
        join public.menu_item m on m.restaurant_id = o.restaurant_id and m.id = o.menu_item_id
        where o.event_id = ${eventId}
    `.catch((error: unknown) => fail("odczytać dań do wyboru", errorMessage(error))),
    readRsvpGuestSources(db, eventId),
    getAvailableMenu(db, eventId),
  ]);
  if (!event) {
    return null;
  }
  return rsvpBoard(
    {
      deadline: event.rsvp_deadline,
      eventDate: event.event_date,
      guestLinksOn: event.guest_access_enabled,
      options: options.flatMap((row) => {
        const dish = dishOf(row.dish_name, row.dish_course);
        return dish ? [dish] : [];
      }),
      available: available.map((item): RsvpOptionDto => ({ name: item.name, course: item.course })),
      guests: sources,
    },
    now,
  );
}

// What the kitchen tablet's RSVP summary needs besides the guest list (RestaurantViewDto.rsvp): whether the event has
// dish options, and every answer with its dish — two reads, run alongside the tablet's other reads; kitchenRsvpOf
// (rules.ts) puts them together with the guests.
export async function readKitchenRsvp(db: PgClient, eventId: number): Promise<KitchenRsvpRows> {
  const [options, answers] = await Promise.all([
    db<{ count: number }[]>`
      select count(*) as count from public.event_rsvp_option where event_id = ${eventId}
    `
      .then(one)
      .catch((error: unknown) => fail("odczytać dań do wyboru", errorMessage(error))),
    db<RsvpAnswerRow[]>`
      select r.guest_id, r.answered_by, r.answered_at, m.name as dish_name, m.course as dish_course
        from public.guest_rsvp r
        left join public.menu_item m on m.restaurant_id = r.restaurant_id and m.id = r.menu_item_id
        where r.event_id = ${eventId}
    `.catch((error: unknown) => fail("odczytać odpowiedzi gości", errorMessage(error))),
  ]);
  return toKitchenRsvp(options.count, answers);
}

// The two reads → the kitchen's rows (shared with the temporary supabase reader, legacy-supabase.ts).
export function toKitchenRsvp(optionCount: number, answers: readonly RsvpAnswerRow[]): KitchenRsvpRows {
  return {
    hasOptions: optionCount > 0,
    answers: new Map(
      answers.map((row) => [
        row.guest_id,
        { answeredBy: row.answered_by, answeredAt: row.answered_at, dish: dishOf(row.dish_name, row.dish_course) },
      ]),
    ),
  };
}

export interface RsvpSettings {
  // An ISO instant, or null = RSVP off; undefined = unchanged.
  deadline?: string | null;
  // Close the answers now (the earlier of `now` and the database's clock).
  close?: boolean;
  // Normalised dish names (parseOptionNames); undefined = unchanged, [] = none.
  options?: string[];
}

export type UpdateRsvpSettingsResult =
  { status: "updated" } | { status: "not-on-menu"; name: string } | { status: "not-found" };

// The client's settings: the options first (every name must be on the event's available menu, resolved to its item),
// then the deadline. Unknown events and templates → not-found.
export async function updateRsvpSettings(
  db: PgClient,
  eventId: number,
  settings: RsvpSettings,
  now: Date,
): Promise<UpdateRsvpSettingsResult> {
  if (settings.options !== undefined) {
    const available = await getAvailableMenu(db, eventId);
    const ids: number[] = [];
    for (const name of settings.options) {
      const item = findMenuItem(available, name);
      if (!item) {
        return { status: "not-on-menu", name };
      }
      ids.push(item.id);
    }
    try {
      await rpcVoid(db, "set_event_rsvp_options", { p_event_id: eventId, p_item_ids: ids });
    } catch (error) {
      const message = errorMessage(error);
      if (message.includes("EVENT_NOT_FOUND")) {
        return { status: "not-found" };
      }
      if (message.includes("ITEM_NOT_FOUND")) {
        // A catalog item deleted between the read and the write.
        return { status: "not-on-menu", name: settings.options[0] ?? "" };
      }
      fail("zapisać dań do wyboru", message);
    }
  }
  if (settings.close) {
    const data = await rpcValue<boolean | null>(db, "close_event_rsvp", {
      p_event_id: eventId,
      p_now: now.toISOString(),
    }).catch((error: unknown) => fail("zamknąć potwierdzeń", errorMessage(error)));
    if (!data) {
      return { status: "not-found" };
    }
  } else if (settings.deadline !== undefined) {
    const data = await db`
      update public.event
        set rsvp_deadline = ${settings.deadline}
        where id = ${eventId} and is_template = false
        returning id
    `.catch((error: unknown) => fail("zapisać terminu potwierdzeń", errorMessage(error)));
    if (data.length === 0) {
      return { status: "not-found" };
    }
  }
  return { status: "updated" };
}
