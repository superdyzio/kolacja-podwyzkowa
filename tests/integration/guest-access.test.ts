import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { generateAccessKey, isWellFormedAccessKey } from "@/lib/access/keys";
import { decideAccess, resolveAccess } from "@/lib/access/resolve";
import type { DbClient } from "@/lib/postgres-client";
import { errorMessage, one, sqlState } from "@/lib/sql";
import {
  createTestEvent,
  deleteTestGuests,
  hasLocalDb,
  hasSupabaseRest,
  localDb,
  readGuestAccessEnabled,
  readGuestKeys,
  releaseTestEvent,
  supabaseRestEnv,
  testTag,
  writeGuestAccessEnabled,
  type TestEvent,
} from "./helpers";

const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";

// Personal guest keys (S-05) and the guest rows of the access matrix (PRD Access Control): a guest key opens /g/
// paths only while guest access is on, and never another role's paths. Tests use their own guests and put the
// shared guest-access switch back after every test.
describe.skipIf(!hasLocalDb)("guest keys and guest access", () => {
  let db: DbClient;
  let event: TestEvent;
  let originalEnabled = false;
  const tag = testTag();
  const names = [`Klucz ${tag} A`, `Klucz ${tag} B`];
  let ids: number[] = [];
  let keys: string[] = [];

  // The SQLSTATE a statement fails with, null when it succeeds (an error without one gives its text instead).
  const codeOf = (query: Promise<unknown>) =>
    query.then(
      () => null,
      (error: unknown) => sqlState(error) ?? errorMessage(error),
    );

  beforeAll(async () => {
    db = localDb();
    event = await createTestEvent(db);
    originalEnabled = await readGuestAccessEnabled(db, event.id);
    // Inserted without a key on purpose: the column default must provide one.
    const data = await db<{ id: number; display_name: string }[]>`
      insert into public.guest ${db(
        names.map((display_name) => ({ event_id: event.id, display_name })),
        "event_id",
        "display_name",
      )}
      returning id, display_name
    `;
    ids = names.map((name) => data.find((row) => row.display_name === name)?.id ?? 0);
    const keyById = await readGuestKeys(db, ids);
    keys = ids.map((id) => keyById.get(id) ?? "");
  });

  afterEach(async () => {
    await writeGuestAccessEnabled(db, event.id, originalEnabled);
  });

  afterAll(async () => {
    await deleteTestGuests(db, ids);
    await releaseTestEvent(db, event);
  });

  describe("keys", () => {
    it("gives every new guest a well-formed key of its own", () => {
      expect(keys).toHaveLength(2);
      for (const key of keys) {
        expect(isWellFormedAccessKey(key)).toBe(true);
      }
      expect(keys[0]).not.toBe(keys[1]);
      expect(keys).not.toContain(event.organizerKey);
      expect(keys).not.toContain(event.tvKey);
    });

    it("has a key for every guest in the database (existing guests were backfilled)", async () => {
      const data = await db<{ access_key: string }[]>`select access_key from public.guest`;
      expect(data.every((row) => isWellFormedAccessKey(row.access_key))).toBe(true);
      expect(new Set(data.map((row) => row.access_key)).size).toBe(data.length);
    });

    it("refuses a duplicate key", async () => {
      const code = await codeOf(db`update public.guest set access_key = ${keys[0]} where id = ${ids[1]}`);
      expect(code).toBe(UNIQUE_VIOLATION);
    });

    it.each(["short", "AbCdEfGhIjKlMnOpQrStUv+/", `${"A".repeat(24)}=`])(
      "refuses the malformed key %j",
      async (bad) => {
        const code = await codeOf(db`update public.guest set access_key = ${bad} where id = ${ids[1]}`);
        expect(code).toBe(CHECK_VIOLATION);
      },
    );
  });

  describe("access matrix", () => {
    it("denies a guest key while guest access is off", async () => {
      await writeGuestAccessEnabled(db, event.id, false);
      expect(await resolveAccess(localDb(), "guest", keys[0])).toBeNull();
      expect(await decideAccess(localDb(), `/g/${keys[0]}`)).toEqual({ kind: "denied", status: 404, isApi: false });
      expect(await decideAccess(localDb(), `/api/g/${keys[0]}/state`)).toEqual({
        kind: "denied",
        status: 404,
        isApi: true,
      });
    });

    it("grants the guest's own identity, and no keys, while guest access is on", async () => {
      await writeGuestAccessEnabled(db, event.id, true);
      const access = await resolveAccess(localDb(), "guest", keys[0]);
      expect(access).toEqual({
        role: "guest",
        // event-modules: a test event has the new-event defaults (AI topics and the guessing game off).
        event: {
          id: event.id,
          name: event.name,
          modules: {
            questions: true,
            aiTopics: false,
            guessing: false,
            seatingDraw: true,
            tvSpotlight: true,
            pubQuiz: false,
          },
        },
        guest: { id: ids[0], displayName: names[0] },
      });
      const serialized = JSON.stringify(access);
      for (const key of [...keys, event.organizerKey, event.tvKey]) {
        expect(serialized).not.toContain(key);
      }
      expect((await decideAccess(localDb(), `/g/${keys[1]}`)).kind).toBe("granted");
      expect((await decideAccess(localDb(), `/api/g/${keys[1]}/state`)).kind).toBe("granted");
    });

    it("denies unknown and malformed guest keys and other roles' keys on guest paths", async () => {
      await writeGuestAccessEnabled(db, event.id, true);
      for (const key of [generateAccessKey(), "garbage", event.organizerKey, event.tvKey]) {
        expect(await resolveAccess(localDb(), "guest", key)).toBeNull();
        expect((await decideAccess(localDb(), `/g/${key}`)).kind).toBe("denied");
      }
    });

    it("never lets a guest key open organizer or TV paths", async () => {
      await writeGuestAccessEnabled(db, event.id, true);
      for (const path of [
        `/o/${keys[0]}`,
        `/o/${keys[0]}/linki`,
        `/api/o/${keys[0]}/guests`,
        `/api/o/${keys[0]}/guest-links`,
        `/tv/${keys[0]}`,
        `/api/tv/${keys[0]}/seating`,
      ]) {
        expect((await decideAccess(localDb(), path)).kind).toBe("denied");
      }
    });

    it("kills the old link as soon as the key is replaced", async () => {
      await writeGuestAccessEnabled(db, event.id, true);
      const replacement = generateAccessKey();
      await db`update public.guest set access_key = ${replacement} where id = ${ids[1]}`;
      expect(await resolveAccess(localDb(), "guest", keys[1])).toBeNull();
      expect((await resolveAccess(localDb(), "guest", replacement))?.role).toBe("guest");
      keys[1] = replacement;
    });

    it("denies the link of a deleted guest", async () => {
      await writeGuestAccessEnabled(db, event.id, true);
      const data = one(
        await db<{ id: number; access_key: string }[]>`
          insert into public.guest ${db({ event_id: event.id, display_name: `Klucz ${tag} C` })}
          returning id, access_key
        `,
      );
      await deleteTestGuests(db, [data.id]);
      expect(await resolveAccess(localDb(), "guest", data.access_key)).toBeNull();
    });
  });

  describe("public REST API", () => {
    it.skipIf(!hasSupabaseRest)(
      "never serves guest keys or the guest-access switch to anonymous requests",
      async () => {
        const env = supabaseRestEnv();
        if (!env) {
          throw new Error("unreachable: the probe is skipped without a local Supabase");
        }
        for (const headers of [{}, { apikey: "anything" }] as Record<string, string>[]) {
          for (const path of ["guest?select=access_key", "event?select=guest_access_enabled"]) {
            const response = await fetch(`${env.url}/rest/v1/${path}`, { headers });
            const body = await response.text();
            for (const key of keys) {
              expect(body).not.toContain(key);
            }
            if (response.ok) {
              expect(JSON.parse(body)).toEqual([]);
            }
          }
        }
      },
    );
  });
});
