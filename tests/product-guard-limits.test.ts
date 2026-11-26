import { describe, expect, it } from "vitest";
import {
  allowanceFor,
  bucketStart,
  effectiveLimit,
  guardWindows,
  pairWindows,
  readHolds,
  wipedStore,
} from "../app/domain/guard-limits";

const MINUTE = 60_000;

describe("guard limits", () => {
  it("follow section 11 for the kinds package 3 writes", () => {
    expect(guardWindows("CHANGED_FIELDS", { links: 100 })).toEqual([
      { limit: 100, windowMs: 15 * MINUTE },
    ]);
    expect(guardWindows("CHANGED_FIELDS", { links: 2000 })).toEqual([
      { limit: 400, windowMs: 15 * MINUTE },
    ]);
    expect(guardWindows("STATUS_AWAY", { links: 100 })).toEqual([
      { limit: 10, windowMs: 60 * MINUTE },
    ]);
    expect(guardWindows("STATUS_AWAY", { links: 1000 })).toEqual([
      { limit: 50, windowMs: 60 * MINUTE },
    ]);
    expect(guardWindows("AUTO_OVERWRITES", { links: 100 })).toEqual([
      { limit: 20, windowMs: 60 * MINUTE },
    ]);
    expect(guardWindows("AUTO_OVERWRITES", { links: 5000 })).toEqual([
      { limit: 100, windowMs: 60 * MINUTE },
    ]);
  });
  it("give deletes two windows, the second catching 15 an hour for a day", () => {
    expect(guardWindows("PRODUCT_DELETES", { links: 10 })).toEqual([
      { limit: 5, windowMs: 60 * MINUTE },
      { limit: 15, windowMs: 24 * 60 * MINUTE },
    ]);
  });
  it("take a limit the owner stored for the first window, and ignore anything else there", () => {
    expect(
      pairWindows("CHANGED_FIELDS", { links: 10 }, { guard: { CHANGED_FIELDS: 3 } }),
    ).toEqual([{ limit: 3, windowMs: 15 * MINUTE }]);
    expect(
      pairWindows("CHANGED_FIELDS", { links: 10 }, { guard: { CHANGED_FIELDS: "x" } }),
    ).toEqual([{ limit: 100, windowMs: 15 * MINUTE }]);
  });
  it("count in 5-minute buckets", () => {
    expect(bucketStart(new Date("2026-11-20T10:07:59Z"))).toEqual(
      new Date("2026-11-20T10:05:00Z"),
    );
  });
  it("Let these through: the count shown plus 10%, while it is valid", () => {
    const now = new Date("2026-11-20T10:00:00Z");
    expect(allowanceFor(104)).toBe(115);
    const hold = {
      held: false,
      allowance: 115,
      allowanceUntil: "2026-11-20T11:00:00Z",
    };
    expect(effectiveLimit(100, hold, now)).toBe(115);
    expect(effectiveLimit(100, hold, new Date("2026-11-20T11:00:01Z"))).toBe(100);
    expect(readHolds({ "CHANGED_FIELDS:A": hold, junk: 3 })).toEqual({
      "CHANGED_FIELDS:A": hold,
    });
  });
  it("call a store wiped only on an EXACT count more than max(10, 10% n) below the active links", () => {
    expect(wipedStore({ count: 89, precision: "EXACT" }, 100)).toBe(true);
    expect(wipedStore({ count: 90, precision: "EXACT" }, 100)).toBe(false);
    expect(wipedStore({ count: 0, precision: "AT_LEAST" }, 100)).toBe(false);
    expect(wipedStore({ count: 1, precision: "EXACT" }, 12)).toBe(true);
    expect(wipedStore({ count: 2, precision: "EXACT" }, 12)).toBe(false);
    expect(wipedStore(null, 100)).toBe(false);
  });
});
