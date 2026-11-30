import type { DbClient } from "@/lib/postgres-client";
import { errorMessage, maybeOne } from "@/lib/sql";
import { base64ToBytes, bytesToBase64, isPlanImageType, sniffImageType } from "@/lib/venue/image";
import type { BrandingDto, LogoDto, PlanImageType, RestaurantBrandingDto } from "@/types";
import { brandTextColor, MAX_LOGO_BYTES, type LogoKind } from "./rules";

// The restaurant's and the client's brand (event-branding, S-18, FR-032). Every function takes the client and the
// event or restaurant id its guard opened (NFR-012) and filters every read and write by it: a key resolves to one
// event, an event to one restaurant, so no route can name another tenant's logo. Venue templates (is_template) have
// no brand. Logos live in their own singleton tables; only the image readers touch the base64 column. DB errors throw.

interface LogoMetadataRow {
  mime_type: string;
  byte_size: number;
  updated_at: string;
}

export interface LogoImage {
  mimeType: PlanImageType;
  bytes: Uint8Array<ArrayBuffer>;
}

export type SaveLogoResult = { status: "saved" } | { status: "too-large" } | { status: "unsupported-type" };

function fail(action: string, message: string): never {
  throw new Error(`Nie udało się ${action}: ${message}`);
}

function toLogoDto(row: LogoMetadataRow | null): LogoDto | null {
  if (!row || !isPlanImageType(row.mime_type)) {
    return null;
  }
  return { mimeType: row.mime_type, byteSize: row.byte_size, version: Date.parse(row.updated_at) };
}

function toImage(row: { mime_type: string; image_base64: string } | null): LogoImage | null {
  if (!row) {
    return null;
  }
  if (!isPlanImageType(row.mime_type)) {
    fail("odczytać logo", `nieznany typ obrazu ${row.mime_type}`);
  }
  return { mimeType: row.mime_type, bytes: base64ToBytes(row.image_base64) };
}

function textColorOf(color: string | null): "#000000" | "#ffffff" | null {
  return color ? brandTextColor(color) : null;
}

// The event's restaurant id (a template or an unknown event → null).
async function restaurantIdOfEvent(db: DbClient, eventId: number): Promise<number | null> {
  const data = await db<{ restaurant_id: number }[]>`
    select restaurant_id from public.event where id = ${eventId} and is_template = false
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać wydarzenia", errorMessage(error)));
  return data?.restaurant_id ?? null;
}

async function readEventLogoMetadata(db: DbClient, eventId: number, action: string): Promise<LogoMetadataRow | null> {
  return db<LogoMetadataRow[]>`
    select mime_type, byte_size, updated_at from public.event_logo where event_id = ${eventId}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail(action, errorMessage(error)));
}

async function readRestaurantLogoMetadata(
  db: DbClient,
  restaurantId: number,
  action: string,
): Promise<LogoMetadataRow | null> {
  return db<LogoMetadataRow[]>`
    select mime_type, byte_size, updated_at from public.restaurant_logo where restaurant_id = ${restaurantId}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail(action, errorMessage(error)));
}

// The brand every page of an event's links shows (guest, TV, tablet, client shell, cards). Metadata only.
export async function getEventBranding(db: DbClient, eventId: number): Promise<BrandingDto | null> {
  const action = "odczytać marki wydarzenia";
  const event = await db<{ brand_name: string | null; restaurant_id: number }[]>`
    select brand_name, restaurant_id from public.event where id = ${eventId} and is_template = false
  `
    .then(maybeOne)
    .catch((error: unknown) => fail(action, errorMessage(error)));
  if (!event) {
    return null;
  }
  const [restaurant, eventLogo, restaurantLogo] = await Promise.all([
    db<{ name: string; brand_color: string | null }[]>`
      select name, brand_color from public.restaurant where id = ${event.restaurant_id}
    `
      .then(maybeOne)
      .catch((error: unknown) => fail(action, errorMessage(error))),
    readEventLogoMetadata(db, eventId, action),
    readRestaurantLogoMetadata(db, event.restaurant_id, action),
  ]);
  if (!restaurant) {
    return null;
  }
  return {
    restaurant: {
      name: restaurant.name,
      color: restaurant.brand_color,
      textColor: textColorOf(restaurant.brand_color),
      logo: toLogoDto(restaurantLogo),
    },
    client: { name: event.brand_name, logo: toLogoDto(eventLogo) },
  };
}

export async function setEventBrandName(db: DbClient, eventId: number, name: string | null): Promise<void> {
  await db`
    update public.event set brand_name = ${name} where id = ${eventId} and is_template = false
  `.catch((error: unknown) => fail("zapisać nazwy marki", errorMessage(error)));
}

function logoRow(
  bytes: Uint8Array,
):
  | { ok: true; row: { mime_type: string; byte_size: number; image_base64: string; updated_at: string } }
  | { ok: false; result: SaveLogoResult } {
  if (bytes.length > MAX_LOGO_BYTES) {
    return { ok: false, result: { status: "too-large" } };
  }
  const mimeType = sniffImageType(bytes);
  if (!mimeType) {
    return { ok: false, result: { status: "unsupported-type" } };
  }
  return {
    ok: true,
    row: {
      mime_type: mimeType,
      byte_size: bytes.length,
      image_base64: bytesToBase64(bytes),
      updated_at: new Date().toISOString(),
    },
  };
}

export async function saveEventLogo(db: DbClient, eventId: number, bytes: Uint8Array): Promise<SaveLogoResult> {
  const prepared = logoRow(bytes);
  if (!prepared.ok) {
    return prepared.result;
  }
  await db`
    insert into public.event_logo ${db({ event_id: eventId, ...prepared.row })}
      on conflict (event_id) do update set
        mime_type = excluded.mime_type,
        byte_size = excluded.byte_size,
        image_base64 = excluded.image_base64,
        updated_at = excluded.updated_at
  `.catch((error: unknown) => fail("zapisać logo wydarzenia", errorMessage(error)));
  return { status: "saved" };
}

export async function deleteEventLogo(db: DbClient, eventId: number): Promise<void> {
  await db`delete from public.event_logo where event_id = ${eventId}`.catch((error: unknown) =>
    fail("usunąć logo wydarzenia", errorMessage(error)),
  );
}

export async function getEventLogo(db: DbClient, eventId: number): Promise<LogoImage | null> {
  const data = await db<{ mime_type: string; image_base64: string }[]>`
    select mime_type, image_base64 from public.event_logo where event_id = ${eventId}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać logo wydarzenia", errorMessage(error)));
  return toImage(data);
}

export async function getRestaurantLogo(db: DbClient, restaurantId: number): Promise<LogoImage | null> {
  const data = await db<{ mime_type: string; image_base64: string }[]>`
    select mime_type, image_base64 from public.restaurant_logo where restaurant_id = ${restaurantId}
  `
    .then(maybeOne)
    .catch((error: unknown) => fail("odczytać logo lokalu", errorMessage(error)));
  return toImage(data);
}

// The logo an event's links show: its own (the client's) or its restaurant's — never any other.
export async function getLogoOfEvent(db: DbClient, eventId: number, kind: LogoKind): Promise<LogoImage | null> {
  if (kind === "event") {
    return getEventLogo(db, eventId);
  }
  const restaurantId = await restaurantIdOfEvent(db, eventId);
  return restaurantId === null ? null : getRestaurantLogo(db, restaurantId);
}

export async function getRestaurantBranding(db: DbClient, restaurantId: number): Promise<RestaurantBrandingDto | null> {
  const action = "odczytać marki lokalu";
  const [restaurant, logo] = await Promise.all([
    db<{ id: number; name: string; brand_color: string | null }[]>`
      select id, name, brand_color from public.restaurant where id = ${restaurantId}
    `
      .then(maybeOne)
      .catch((error: unknown) => fail(action, errorMessage(error))),
    readRestaurantLogoMetadata(db, restaurantId, action),
  ]);
  if (!restaurant) {
    return null;
  }
  return {
    restaurantId: restaurant.id,
    name: restaurant.name,
    color: restaurant.brand_color,
    textColor: textColorOf(restaurant.brand_color),
    logo: toLogoDto(logo),
  };
}

// Name and/or colour (already validated by the rules); undefined = unchanged.
export async function updateRestaurantBranding(
  db: DbClient,
  restaurantId: number,
  change: { name?: string; color?: string | null },
): Promise<void> {
  const update: { name?: string; brand_color?: string | null } = {};
  if (change.name !== undefined) {
    update.name = change.name;
  }
  if (change.color !== undefined) {
    update.brand_color = change.color;
  }
  // Nothing to change: no statement (PostgREST's empty PATCH changed nothing either).
  if (Object.keys(update).length === 0) {
    return;
  }
  await db`update public.restaurant set ${db(update)} where id = ${restaurantId}`.catch((error: unknown) =>
    fail("zapisać marki lokalu", errorMessage(error)),
  );
}

export async function saveRestaurantLogo(
  db: DbClient,
  restaurantId: number,
  bytes: Uint8Array,
): Promise<SaveLogoResult> {
  const prepared = logoRow(bytes);
  if (!prepared.ok) {
    return prepared.result;
  }
  await db`
    insert into public.restaurant_logo ${db({ restaurant_id: restaurantId, ...prepared.row })}
      on conflict (restaurant_id) do update set
        mime_type = excluded.mime_type,
        byte_size = excluded.byte_size,
        image_base64 = excluded.image_base64,
        updated_at = excluded.updated_at
  `.catch((error: unknown) => fail("zapisać logo lokalu", errorMessage(error)));
  return { status: "saved" };
}

export async function deleteRestaurantLogo(db: DbClient, restaurantId: number): Promise<void> {
  await db`delete from public.restaurant_logo where restaurant_id = ${restaurantId}`.catch((error: unknown) =>
    fail("usunąć logo lokalu", errorMessage(error)),
  );
}
