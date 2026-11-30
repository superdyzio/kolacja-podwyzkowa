import { describe, expect, it } from "vitest";
import { clockSkewMs, clockSkewProblem, MAX_CLOCK_SKEW_MS } from "../../scripts/lib/platform.mjs";

// privacy-retention (S-26) + PR #4 review: `npm run retention -- --remote` sends this machine's time as `p_now`, and
// the database decides the term by it, so the script refuses a clock that disagrees with the database server's
// `select now()` — a timestamptz in the form the client gives it (to_json's, with microseconds).

const SERVER = "2026-11-10T18:30:00.123456+00:00";
const SERVER_MS = Date.UTC(2026, 10, 10, 18, 30, 0, 123);

describe("clockSkewMs", () => {
  it("is the local clock minus the server's now()", () => {
    expect(clockSkewMs(SERVER_MS, SERVER)).toBe(0);
    expect(clockSkewMs(SERVER_MS + 1500, SERVER)).toBe(1500);
    expect(clockSkewMs(SERVER_MS - 90_000, SERVER)).toBe(-90_000);
    expect(clockSkewMs(SERVER_MS - 123, "2026-11-10T18:30:00+00:00")).toBe(0);
  });

  it("is null without a readable server time", () => {
    expect(clockSkewMs(SERVER_MS, null)).toBeNull();
    expect(clockSkewMs(SERVER_MS, "")).toBeNull();
    expect(clockSkewMs(SERVER_MS, "wczoraj")).toBeNull();
    expect(clockSkewMs(Number.NaN, SERVER)).toBeNull();
  });
});

describe("clockSkewProblem", () => {
  it("accepts a clock within the limit either way", () => {
    expect(MAX_CLOCK_SKEW_MS).toBe(5 * 60_000);
    expect(clockSkewProblem(0)).toBeNull();
    expect(clockSkewProblem(MAX_CLOCK_SKEW_MS)).toBeNull();
    expect(clockSkewProblem(-MAX_CLOCK_SKEW_MS)).toBeNull();
  });

  it("refuses a clock ahead of or behind the server by more, saying which way and that nothing was deleted", () => {
    const ahead = clockSkewProblem(MAX_CLOCK_SKEW_MS + 1);
    expect(ahead).toContain("spieszy się");
    expect(ahead).toContain("nic nie usunięto");
    const days = clockSkewProblem(-3 * 24 * 60 * 60_000);
    expect(days).toContain("spóźnia się");
    expect(days).toContain("4320 min");
  });

  it("refuses when the server's time is unknown", () => {
    expect(clockSkewProblem(null)).toContain("nic nie usunięto");
    expect(clockSkewProblem(Number.NaN)).toContain("select now()");
  });
});
