import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  deleteEventLogo,
  deleteRestaurantLogo,
  getEventBranding,
  getLogoOfEvent,
  getRestaurantBranding,
  saveEventLogo,
  saveRestaurantLogo,
  setEventBrandName,
  updateRestaurantBranding,
} from "@/lib/branding";
import { MAX_LOGO_BYTES } from "@/lib/branding/rules";
import { errorMessage, one } from "@/lib/sql";
import { createTestEvent, hasLocalDb, localDb, releaseTestEvent, TINY_PNG, type TestEvent } from "./helpers";

// event-branding (S-18): the restaurant's and the client's brand stay inside their own tenant — two restaurants with
// one event each; a logo, a name or a colour of A never shows through B, logos are sniffed and capped.
describe.skipIf(!hasLocalDb)("event branding (local DB)", () => {
  const db = hasLocalDb ? localDb() : (null as never);
  let a: TestEvent;
  let b: TestEvent;

  beforeAll(async () => {
    a = await createTestEvent(db, "marka A");
    b = await createTestEvent(db, "marka B");
  });

  afterAll(async () => {
    await releaseTestEvent(db, a);
    await releaseTestEvent(db, b);
  });

  it("starts unbranded: restaurant name only, no colour, no logos, no client name", async () => {
    const branding = await getEventBranding(localDb(), a.id);
    expect(branding?.restaurant.color).toBeNull();
    expect(branding?.restaurant.textColor).toBeNull();
    expect(branding?.restaurant.logo).toBeNull();
    expect(branding?.client).toEqual({ name: null, logo: null });
    expect(await getLogoOfEvent(localDb(), a.id, "event")).toBeNull();
    expect(await getLogoOfEvent(localDb(), a.id, "restaurant")).toBeNull();
  });

  it("keeps A's restaurant brand and client brand away from B", async () => {
    await updateRestaurantBranding(localDb(), a.restaurantId, { color: "#1e3a8a", name: `Lokal A ${String(a.id)}` });
    expect(await saveRestaurantLogo(localDb(), a.restaurantId, TINY_PNG)).toEqual({ status: "saved" });
    await setEventBrandName(localDb(), a.id, "Acme sp. z o.o.");
    expect(await saveEventLogo(localDb(), a.id, TINY_PNG)).toEqual({ status: "saved" });

    const brandA = await getEventBranding(localDb(), a.id);
    expect(brandA?.restaurant).toMatchObject({
      name: `Lokal A ${String(a.id)}`,
      color: "#1e3a8a",
      textColor: "#ffffff",
    });
    expect(brandA?.restaurant.logo).toMatchObject({ mimeType: "image/png", byteSize: TINY_PNG.length });
    expect(brandA?.client.name).toBe("Acme sp. z o.o.");
    expect(brandA?.client.logo?.mimeType).toBe("image/png");
    expect(Array.from((await getLogoOfEvent(localDb(), a.id, "restaurant"))?.bytes ?? [])).toEqual(
      Array.from(TINY_PNG),
    );
    expect(Array.from((await getLogoOfEvent(localDb(), a.id, "event"))?.bytes ?? [])).toEqual(Array.from(TINY_PNG));

    const brandB = await getEventBranding(localDb(), b.id);
    expect(brandB?.restaurant.color).toBeNull();
    expect(brandB?.restaurant.logo).toBeNull();
    expect(brandB?.client).toEqual({ name: null, logo: null });
    expect(await getLogoOfEvent(localDb(), b.id, "event")).toBeNull();
    expect(await getLogoOfEvent(localDb(), b.id, "restaurant")).toBeNull();
    expect((await getRestaurantBranding(localDb(), b.restaurantId))?.logo).toBeNull();
  });

  it("refuses SVG, HTML and oversized logos and saves nothing", async () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect(await saveEventLogo(localDb(), b.id, svg)).toEqual({ status: "unsupported-type" });
    expect(await saveRestaurantLogo(localDb(), b.restaurantId, new TextEncoder().encode("<html></html>"))).toEqual({
      status: "unsupported-type",
    });
    const huge = new Uint8Array(MAX_LOGO_BYTES + 1);
    huge.set(TINY_PNG);
    expect(await saveEventLogo(localDb(), b.id, huge)).toEqual({ status: "too-large" });
    expect(await getLogoOfEvent(localDb(), b.id, "event")).toBeNull();
  });

  it("the database refuses a malformed colour or an over-long brand name", async () => {
    // The error text a statement fails with, null when it succeeds.
    const failure = (query: Promise<unknown>) =>
      query.then(
        () => null,
        (error: unknown) => errorMessage(error),
      );
    const colour = await failure(db`update public.restaurant set brand_color = 'red' where id = ${b.restaurantId}`);
    expect(colour).not.toBeNull();
    const name = await failure(db`update public.event set brand_name = ${"x".repeat(81)} where id = ${b.id}`);
    expect(name).not.toBeNull();
  });

  it("removes logos and clears the name and colour", async () => {
    await deleteEventLogo(localDb(), a.id);
    await deleteRestaurantLogo(localDb(), a.restaurantId);
    await setEventBrandName(localDb(), a.id, null);
    await updateRestaurantBranding(localDb(), a.restaurantId, { color: null });
    const branding = await getEventBranding(localDb(), a.id);
    expect(branding?.restaurant.logo).toBeNull();
    expect(branding?.restaurant.color).toBeNull();
    expect(branding?.client).toEqual({ name: null, logo: null });
  });

  it("has no brand for a venue template or an unknown event", async () => {
    const template = one(
      await db<{ id: number }[]>`
        insert into public.event ${db({ restaurant_id: a.restaurantId, name: "Szablon marki", is_template: true })}
        returning id
      `,
    );
    const templateId = template.id;
    try {
      expect(await getEventBranding(localDb(), templateId)).toBeNull();
      expect(await getLogoOfEvent(localDb(), templateId, "restaurant")).toBeNull();
      expect(await getEventBranding(localDb(), 999_999_999)).toBeNull();
    } finally {
      await db`delete from public.event where id = ${templateId}`;
    }
  });
});
