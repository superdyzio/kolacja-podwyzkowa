import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveAccess } from "@/lib/access/resolve";
import {
  addRestaurantMember,
  createStaffAccount,
  findEventMembership,
  getSession,
  issueStaffToken,
  redeemStaffToken,
} from "@/lib/auth/service";
import { beginSupport, recordSupportAccess } from "@/lib/support/service";
import { createRestaurant } from "@/lib/event";
import { createRestaurantEvent, listRestaurantEvents } from "@/lib/events/service";
import type { PgClient } from "@/lib/postgres-client";
import { one, rpcRows } from "@/lib/sql";
import {
  applyVenueTemplate,
  createEventFromTemplate,
  createVenueTemplate,
  deleteVenueTemplate,
  findTemplateRow,
  getVenueTemplate,
  listVenueTemplates,
  previewTemplateUpdate,
  renameVenueTemplate,
} from "@/lib/templates/service";
import { getVenue } from "@/lib/venue/service";
import { createTestEvent, hasLocalDb, localPg, readEventKeys, testTag, type TestEvent } from "./helpers";

// venue-templates (S-15): templates are event rows with is_template. Copies share no rows with their source, the update
// matches rooms and tables by name, and no key, list, counter or event guard ever sees a template. Cleanup: every
// event row of the test's restaurants first (templates included — event → restaurant does not cascade), then the
// restaurants, then the account.

const NOW = new Date("2026-11-10T12:00:00Z");

describe.skipIf(!hasLocalDb)("venue templates (integration)", () => {
  let db: PgClient;
  let event: TestEvent;
  let otherRestaurant: number;
  let accountId: number;
  let adminId: number | undefined;
  let templateId: number;
  const tag = testTag();
  const tableIds: Record<string, number> = {};
  const guestIds: Record<string, number> = {};

  async function insert(table: string, row: Record<string, string | number | boolean>): Promise<{ id: number }> {
    return one(await db<{ id: number }[]>`insert into public.${db(table)} ${db(row)} returning id`);
  }

  beforeAll(async () => {
    db = localPg();
    event = await createTestEvent(db, "szablony");
    otherRestaurant = (await createRestaurant(localPg(), `Restauracja obca ${tag}`)).id;
    const account = await createStaffAccount(localPg(), { email: `szablony-${tag}@test.stolik` });
    if (account.status !== "created") throw new Error(account.status);
    accountId = account.id;
    await addRestaurantMember(localPg(), event.restaurantId, accountId, "owner");

    await db`
      insert into public.venue_plan (event_id, mime_type, byte_size, image_base64, chair_pitch)
        values (${event.id}, 'image/png', 3, 'AAAA', 0.05)
    `;
    const hall = await insert("venue_room", {
      event_id: event.id,
      name: "Sala główna",
      outline_x: 0.1,
      outline_y: 0.1,
      outline_w: 0.5,
      outline_h: 0.5,
    });
    const garden = await insert("venue_room", { event_id: event.id, name: "Ogród" });
    for (const [name, room, seats, rotation] of [
      ["A", hall.id, 8, 30],
      ["B", hall.id, 6, 0],
      ["Altana", garden.id, 4, 0],
    ] as const) {
      const row = await insert("venue_table", {
        event_id: event.id,
        room_id: room,
        name,
        seat_count: seats,
        shape: "round",
        pos_x: 0.3,
        pos_y: 0.4,
        rotation,
      });
      tableIds[name] = row.id;
    }
    for (const [name, table, seat, pinned] of [
      ["Ania", "A", 1, false],
      ["Bartek", "A", 7, true],
      ["Celina", "B", 6, false],
      ["Darek", "Altana", 2, false],
    ] as const) {
      const guest = await insert("guest", { event_id: event.id, display_name: `${name} ${tag}` });
      guestIds[name] = guest.id;
      await db`
        insert into public.seat_assignment (event_id, guest_id, table_id, seat, is_pinned)
          values (${event.id}, ${guest.id}, ${tableIds[table]}, ${seat}, ${pinned})
      `;
    }
    await insert("order_item", {
      event_id: event.id,
      name: "Deska serów",
      quantity: 1,
      unit_price_grosze: 5000,
      table_id: tableIds.B,
    });
  });

  afterAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- unset when beforeAll failed early
    if (!event) return;
    await db`delete from public.event where restaurant_id = any(${[event.restaurantId, otherRestaurant]})`;
    await db`delete from public.restaurant where id = any(${[event.restaurantId, otherRestaurant]})`;
    await db`delete from public.staff_account where id = any(${[accountId, adminId ?? accountId]})`;
  });

  it("copies an event's room into a new template that shares no rows with it", async () => {
    const created = await createVenueTemplate(localPg(), event.restaurantId, `Szablon ${tag}`, event.id);
    if (created.status !== "created") throw new Error(created.status);
    templateId = created.template.id;
    expect(created.template).toEqual({
      id: templateId,
      name: `Szablon ${tag}`,
      roomCount: 2,
      tableCount: 3,
      seatCount: 18,
      hasPlan: true,
    });
    const source = await getVenue(localPg(), event.id);
    const copy = await getVenue(localPg(), templateId);
    expect(copy.chairPitch).toBe(0.05);
    expect(copy.plan?.byteSize).toBe(3);
    const strip = (venue: typeof source) => ({
      rooms: venue.rooms.map((room) => ({ name: room.name, outline: room.outline })),
      tables: venue.tables.map(({ name, seatCount, shape, x, y, rotation }) => ({
        name,
        seatCount,
        shape,
        x,
        y,
        rotation,
      })),
    });
    expect(strip(copy)).toEqual(strip(source));
    // Rooms and tables have their own id sequences: compare each kind with its own.
    const roomIds = new Set(source.rooms.map((room) => room.id));
    const sourceTableIds = new Set(source.tables.map((table) => table.id));
    expect(copy.rooms.some((room) => roomIds.has(room.id))).toBe(false);
    expect(copy.tables.some((table) => sourceTableIds.has(table.id))).toBe(false);
    const guests = one(
      await db<{ count: number }[]>`select count(*) as count from public.guest where event_id = ${templateId}`,
    );
    const questions = one(
      await db<{ count: number }[]>`select count(*) as count from public.question where event_id = ${templateId}`,
    );
    expect(guests.count).toBe(0);
    expect(questions.count).toBe(0);
    expect(await listVenueTemplates(localPg(), event.restaurantId)).toEqual([created.template]);
  });

  it("never shows a template as an event: lists, counters, keys and the event guard leave it out", async () => {
    const lists = await listRestaurantEvents(localPg(), event.restaurantId, NOW);
    const listed = [...lists.upcoming, ...lists.past, ...lists.archived].map((row) => row.id);
    expect(listed).toEqual([event.id]);
    const restaurants = await rpcRows<{ id: number; event_count: number }>(db, "platform_restaurant_list");
    expect(restaurants.find((row) => row.id === event.restaurantId)?.event_count).toBe(1);

    const keys = await readEventKeys(db, templateId);
    expect(await resolveAccess(localPg(), "organizer", keys.organizerKey)).toBeNull();
    expect(await resolveAccess(localPg(), "tv", keys.tvKey)).toBeNull();
    expect(await resolveAccess(localPg(), "restaurant", keys.restaurantKey)).toBeNull();
    expect(await findEventMembership(localPg(), accountId, templateId)).toBeNull();
    expect((await findEventMembership(localPg(), accountId, event.id))?.event.id).toBe(event.id);

    // A template never gets the guests' switch (DB check).
    await expect(db`update public.event set guest_access_enabled = true where id = ${templateId}`).rejects.toThrow(
      "event_template_no_guest_access",
    );

    // The template guard's first step opens templates only.
    expect(await findTemplateRow(localPg(), event.id)).toBeNull();
    expect(await findTemplateRow(localPg(), templateId)).toMatchObject({
      id: templateId,
      restaurantId: event.restaurantId,
    });
  });

  it("the admin's support path never opens a template as an event (and writes no log row for it)", async () => {
    const created = await createStaffAccount(localPg(), {
      email: `szablony-admin-${tag}@test.stolik`,
      isPlatformAdmin: true,
    });
    if (created.status !== "created") throw new Error(created.status);
    adminId = created.id;
    const link = await issueStaffToken(localPg(), created.id, "invite");
    if (link.status !== "issued") throw new Error("link");
    const password = "haslo-szablonow-123";
    const redeemed = await redeemStaffToken(localPg(), link.token, { password, repeat: password });
    if (redeemed.status !== "ok") throw new Error(redeemed.status);
    const session = await getSession(localPg(), redeemed.session.token);
    if (!session) throw new Error("session");
    expect((await beginSupport(localPg(), session, event.restaurantId, "Sprawdzenie szablonów")).status).toBe(
      "entered",
    );
    const request = { method: "GET", path: "/api/panel/events/x" };
    expect(await recordSupportAccess(localPg(), session.sessionId, { eventId: templateId }, request)).toBeNull();
    expect((await recordSupportAccess(localPg(), session.sessionId, { eventId: event.id }, request))?.event?.id).toBe(
      event.id,
    );
    const rows = await db<{ kind: string; event_id: number | null }[]>`
      select kind, event_id from public.support_log where restaurant_id = ${event.restaurantId}
    `;
    expect(rows.filter((row) => row.kind === "access").map((row) => row.event_id)).toEqual([event.id]);
  });

  it("previews and applies „Zaktualizuj z szablonu”: matched tables keep their rows, others lose their seats", async () => {
    const template = await getVenue(localPg(), templateId);
    const byName = (name: string) => template.tables.find((table) => table.name === name)?.id ?? 0;
    const garden = template.rooms.find((room) => room.name === "Ogród")?.id ?? 0;
    // In the template: the garden (with Altana) goes, A shrinks to 6, B is renamed in other case, a terrace with a new
    // table comes.
    await db`delete from public.venue_room where id = ${garden}`;
    await db`update public.venue_table set seat_count = 6 where id = ${byName("A")}`;
    await db`update public.venue_table set name = 'b' where id = ${byName("B")}`;
    const terrace = await insert("venue_room", { event_id: templateId, name: "Taras" });
    await insert("venue_table", {
      event_id: templateId,
      room_id: terrace.id,
      name: "Nowy",
      seat_count: 10,
      shape: "rectangular",
      pos_x: 0.8,
      pos_y: 0.8,
      rotation: 0,
    });

    const preview = await previewTemplateUpdate(localPg(), event.restaurantId, event.id, templateId);
    expect(preview).toEqual({
      templateId,
      templateName: `Szablon ${tag}`,
      lost: [
        { guestName: `Bartek ${tag}`, table: "A", seat: 7 },
        { guestName: `Darek ${tag}`, table: "Altana", seat: 2 },
      ],
      tablesAdded: ["Nowy"],
      tablesRemoved: ["Altana"],
      tablesResized: ["A"],
      roomsAdded: ["Taras"],
      roomsRemoved: ["Ogród"],
      planChange: "replaced",
    });

    const applied = await applyVenueTemplate(localPg(), event.restaurantId, event.id, templateId);
    expect(applied).toEqual({
      status: "applied",
      result: {
        seatsBefore: 4,
        seatsAfter: 2,
        roomsAdded: 1,
        roomsRemoved: 1,
        tablesAdded: 1,
        tablesRemoved: 1,
        tablesKept: 2,
      },
    });
    const seats = await db<{ guest_id: number; table_id: number; seat: number }[]>`
      select guest_id, table_id, seat from public.seat_assignment where event_id = ${event.id}
    `;
    // Exactly the guests the preview named lost their seats.
    expect(seats.map((row) => row.guest_id).sort()).toEqual([guestIds.Ania, guestIds.Celina].sort());
    expect(seats.find((row) => row.guest_id === guestIds.Celina)?.table_id).toBe(tableIds.B);
    const order = one(
      await db<{ table_id: number | null }[]>`select table_id from public.order_item where event_id = ${event.id}`,
    );
    expect(order.table_id).toBe(tableIds.B);
    const venue = await getVenue(localPg(), event.id);
    expect(venue.rooms.map((room) => room.name).sort()).toEqual(["Sala główna", "Taras"]);
    expect(venue.tables.map((table) => [table.name, table.seatCount])).toEqual(
      expect.arrayContaining([
        ["A", 6],
        ["b", 6],
        ["Nowy", 10],
      ]),
    );
    expect(venue.tables).toHaveLength(3);
    // The template keeps its own rows.
    expect((await getVenue(localPg(), templateId)).tables.some((table) => table.id === tableIds.B)).toBe(false);
  });

  it("creates an event from a template with a copy of its room and the starter questions", async () => {
    const created = await createEventFromTemplate(localPg(), event.restaurantId, templateId, {
      name: `Z szablonu ${tag}`,
      date: "2026-12-12",
      expectedGuests: 40,
    });
    if (created.status !== "created") throw new Error(created.status);
    const copy = await getVenue(localPg(), created.eventId);
    const template = await getVenue(localPg(), templateId);
    expect(copy.tables.map((table) => table.name)).toEqual(template.tables.map((table) => table.name));
    expect(copy.tables.some((table) => template.tables.some((other) => other.id === table.id))).toBe(false);
    const questions = one(
      await db<{ count: number }[]>`select count(*) as count from public.question where event_id = ${created.eventId}`,
    );
    expect(questions.count).toBeGreaterThan(0);
    const card = await createRestaurantEvent(
      localPg(),
      event.restaurantId,
      { name: `Z szablonu przez panel ${tag}`, date: "2026-12-13", expectedGuests: null, templateId },
      NOW,
    );
    expect(card.status).toBe("created");
  });

  it("refuses other restaurants, swapped ids and deleted templates alike", async () => {
    expect(await createVenueTemplate(localPg(), otherRestaurant, "Obcy", event.id)).toEqual({ status: "not-found" });
    expect(
      await createVenueTemplate(localPg(), event.restaurantId, "Z szablonu jako źródło", templateId),
    ).toMatchObject({
      status: "created",
    });
    expect(
      await createEventFromTemplate(localPg(), otherRestaurant, templateId, {
        name: "x",
        date: "2026-12-12",
        expectedGuests: null,
      }),
    ).toEqual({ status: "not-found" });
    expect(
      await createEventFromTemplate(localPg(), event.restaurantId, event.id, {
        name: "x",
        date: "2026-12-12",
        expectedGuests: null,
      }),
    ).toEqual({ status: "not-found" });
    expect(await getVenueTemplate(localPg(), otherRestaurant, templateId)).toBeNull();
    expect(await getVenueTemplate(localPg(), event.restaurantId, event.id)).toBeNull();
    expect(await applyVenueTemplate(localPg(), otherRestaurant, event.id, templateId)).toEqual({ status: "not-found" });
    expect(await applyVenueTemplate(localPg(), event.restaurantId, templateId, templateId)).toEqual({
      status: "not-found",
    });
    expect(await previewTemplateUpdate(localPg(), event.restaurantId, event.id, event.id)).toBeNull();
    expect(await renameVenueTemplate(localPg(), otherRestaurant, templateId, "x")).toBe("not-found");
    expect(await renameVenueTemplate(localPg(), event.restaurantId, event.id, "x")).toBe("not-found");
    expect(await renameVenueTemplate(localPg(), event.restaurantId, templateId, `Nowa nazwa ${tag}`)).toBe("updated");
    expect(await deleteVenueTemplate(localPg(), otherRestaurant, templateId)).toBe("not-found");
    expect(await deleteVenueTemplate(localPg(), event.restaurantId, event.id)).toBe("not-found");
    expect(await deleteVenueTemplate(localPg(), event.restaurantId, templateId)).toBe("deleted");
    expect(await findTemplateRow(localPg(), templateId)).toBeNull();
    // The event updated from it keeps its own room.
    expect((await getVenue(localPg(), event.id)).tables).toHaveLength(3);
  });
});
