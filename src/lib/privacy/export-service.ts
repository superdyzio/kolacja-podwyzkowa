import { getGuessBoard } from "@/lib/guesses/service";
import { getGuestList } from "@/lib/guests/service";
import { getDrinkItems } from "@/lib/orders/drinks-service";
import { billTotalGrosze, drinkTotals } from "@/lib/orders/drinks";
import { orderTotals } from "@/lib/orders/rules";
import { getOrderItems } from "@/lib/orders/service";
import type { PgClient } from "@/lib/postgres-client";
import { getQuizBoard } from "@/lib/quiz/service";
import { getRsvpBoard } from "@/lib/rsvp/service";
import { toPublishedSeating } from "@/lib/seating/published";
import { getLatestSnapshot } from "@/lib/seating/service";
import { errorMessage, maybeOne } from "@/lib/sql";
import type { DbClient } from "@/lib/supabase-client";
import { getVenue } from "@/lib/venue/service";
import type { EventExportDto, EventExportGuestDto, EventExportOrderLineDto } from "@/types";
import { guestDataDeleteAfter } from "./rules";

// The event export (privacy-retention, S-26; FR-040): everything an owner or a manager may want to keep before the
// guests' data is deleted, composed from the services the client's pages read. Reached only through the members-only
// guard (panelMemberEventApi), which applies the retention first — an expired event exports without guests. Never
// an id, a link key, a token or a hash: guests, tables and rooms by name.
//
// own-postgres (phases 2–3): `pg` for the event row, the guests, the RSVP and the venue (ported); `db` (supabase-js)
// only for the latest snapshot (seating, area d), the orders and the drinks (e), the guesses and the quiz (f). The last
// of those areas to be ported folds the two clients into one.

function fail(message: string): never {
  throw new Error(`Nie udało się przygotować eksportu: ${message}`);
}

// null = no such event in this restaurant (or a venue template).
interface ExportEventRow {
  name: string;
  event_date: string;
  archived_at: string | null;
  guest_data_purged_at: string | null;
  restaurant_name: string;
  guest_retention_days: number;
}

export async function getEventExport(
  db: DbClient,
  pg: PgClient,
  restaurantId: number,
  eventId: number,
  now: Date,
): Promise<EventExportDto | null> {
  const event = await pg<ExportEventRow[]>`
    select e.name, e.event_date, e.archived_at, e.guest_data_purged_at,
           r.name as restaurant_name, r.guest_retention_days
      from public.event e
      join public.restaurant r on r.id = e.restaurant_id
      where e.id = ${eventId} and e.restaurant_id = ${restaurantId} and e.is_template = false
  `
    .then(maybeOne)
    .catch((error: unknown) => fail(errorMessage(error)));
  if (!event) {
    return null;
  }
  const [guestList, rsvp, venue, snapshot, orderItems, drinks, guesses, quiz] = await Promise.all([
    getGuestList(pg, eventId),
    getRsvpBoard(pg, eventId, now),
    getVenue(pg, eventId),
    getLatestSnapshot(db, eventId),
    getOrderItems(db, eventId),
    getDrinkItems(db, eventId),
    getGuessBoard(db, eventId),
    getQuizBoard(db, eventId),
  ]);

  const names = new Map(guestList.guests.map((guest) => [guest.id, guest.displayName]));
  const groupOf = new Map<number, number>();
  const groups = guestList.groups.map((group, index) => {
    for (const id of group.memberIds) {
      groupOf.set(id, index + 1);
    }
    return group.memberIds.map((id) => names.get(id) ?? "");
  });
  const rsvpOn = rsvp?.deadline != null;
  const rsvpOf = new Map((rsvp?.guests ?? []).map((row) => [row.id, row]));
  const guessOf = new Map(guesses.guests.map((row) => [row.id, row]));
  const snapshotTables = new Map((snapshot?.tables ?? []).map((table) => [table.snapshotTableId, table]));
  const seatOf = new Map<number, EventExportGuestDto["seat"]>();
  for (const seat of snapshot?.seats ?? []) {
    const table = snapshotTables.get(seat.snapshotTableId);
    if (seat.guestId !== null && table) {
      seatOf.set(seat.guestId, { room: table.roomName, table: table.name, seat: seat.seat });
    }
  }

  const guests = guestList.guests.map((guest): EventExportGuestDto => {
    const answer = rsvpOf.get(guest.id);
    const guess = guessOf.get(guest.id);
    return {
      name: guest.displayName,
      absent: guest.isAbsent,
      group: groupOf.get(guest.id) ?? null,
      diets: guest.diets,
      dietNote: guest.dietNote,
      rsvp:
        rsvpOn && answer
          ? {
              attending: answer.attending,
              dish: answer.dish,
              byOrganizer: answer.byOrganizer,
              answeredAt: answer.answeredAt,
            }
          : null,
      seat: seatOf.get(guest.id) ?? null,
      guess:
        guess?.amountGrosze != null ? { amountGrosze: guess.amountGrosze, predictedPlace: guess.predictedPlace } : null,
    };
  });

  const tableNames = new Map(venue.tables.map((table) => [table.id, table.name]));
  const lines = orderItems.map((item): EventExportOrderLineDto => {
    const guest = item.guestId !== null ? names.get(item.guestId) : undefined;
    const table = item.tableId !== null ? tableNames.get(item.tableId) : undefined;
    return {
      name: item.name,
      course: item.course,
      note: item.note,
      quantity: item.quantity,
      unitPriceGrosze: item.unitPriceGrosze,
      totalGrosze: item.quantity * item.unitPriceGrosze,
      deliveredPieces: item.deliveredPieces.length,
      place: guest !== undefined ? { guest } : table !== undefined ? { table } : null,
    };
  });
  const dishes = orderTotals(orderItems);
  const drinkSum = drinkTotals(drinks);
  const published = toPublishedSeating(snapshot);

  return {
    version: 1,
    exportedAt: now.toISOString(),
    event: {
      name: event.name,
      date: event.event_date,
      restaurant: event.restaurant_name,
      archived: event.archived_at !== null,
      guestData: {
        retentionDays: event.guest_retention_days,
        deleteAfter: guestDataDeleteAfter(event.event_date, event.guest_retention_days),
        purgedAt: event.guest_data_purged_at,
      },
    },
    guests,
    groups,
    rsvp:
      rsvp?.deadline != null
        ? {
            deadline: rsvp.deadline,
            open: rsvp.open,
            options: rsvp.options.map(({ name, course }) => ({ name, course })),
          }
        : null,
    venue: {
      rooms: venue.rooms.map((room) => ({
        name: room.name,
        tables: venue.tables
          .filter((table) => table.roomId === room.id)
          .map((table) => ({ name: table.name, shape: table.shape, seatCount: table.seatCount })),
      })),
    },
    seating: published ? { publishedAt: published.publishedAt, tables: published.tables } : null,
    orders: {
      lines,
      drinks: drinks.map((drink) => ({
        name: drink.name,
        quantity: drink.quantity,
        unitPriceGrosze: drink.unitPriceGrosze,
        totalGrosze: drink.quantity * drink.unitPriceGrosze,
      })),
      dishesGrosze: dishes.totalGrosze,
      drinksGrosze: drinkSum.totalGrosze,
      billGrosze: billTotalGrosze(dishes, drinkSum),
    },
    guesses: { intakeOpen: guesses.intakeOpen, correctAmountGrosze: guesses.correctAmountGrosze },
    // pub-quiz (S-28): every question with its correct option, the live standings by name (after a purge: none).
    quiz: {
      questions: (quiz?.questions ?? []).map((question) => ({
        text: question.text,
        options: question.options,
        correct: question.correct,
        asked: question.askedAt !== null,
        closed: question.closedAt !== null,
      })),
      standings: (quiz?.standings ?? []).map(({ place, name, points }) => ({ place, name, points })),
    },
  };
}
