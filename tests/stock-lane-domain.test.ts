import { describe, expect, it } from "vitest";
import { classifyRead } from "../app/domain/stock-sync";
import {
  locationSides,
  productSides,
  sideOfShop,
  variantSides,
} from "../app/domain/sides";
import {
  jobMode,
  keyMode,
  type PairAutomationState,
} from "../app/domain/run-mode";
import {
  WRITE_OPERATIONS,
  isRunModeGated,
  jobKeys,
  jobTrigger,
  wouldWriteDelay,
} from "../app/domain/job-operations";
import type { Switches } from "../app/domain/write-gates";
import { budgetWait } from "../app/services/shopify-client.server";

const level = (overrides: Record<string, unknown> = {}) => ({
  id: "gid://shopify/InventoryLevel/1?inventory_item_id=2",
  isActive: true,
  updatedAt: "2026-11-20T10:00:00Z",
  location: { id: "gid://shopify/Location/1", isActive: true },
  quantities: [
    { name: "available", quantity: 7, updatedAt: "2026-11-20T10:00:05Z" },
    { name: "committed", quantity: 2, updatedAt: null },
  ],
  ...overrides,
});
const item = (overrides: Record<string, unknown> = {}) => ({
  id: "gid://shopify/InventoryItem/2",
  tracked: true,
  updatedAt: "2026-11-01T00:00:00Z",
  inventoryLevel: level(),
  ...overrides,
});

describe("classifyRead", () => {
  it("reads available, committed and the available quantity's time", () => {
    expect(classifyRead(item())).toEqual({
      kind: "VALUE",
      available: 7,
      committed: 2,
      updatedAt: new Date("2026-11-20T10:00:05Z"),
    });
    // With no time on the quantity, the level's.
    expect(
      classifyRead(
        item({
          inventoryLevel: level({
            quantities: [
              { name: "available", quantity: -3 },
              { name: "committed", quantity: 0 },
            ],
          }),
        }),
      ),
    ).toEqual({
      kind: "VALUE",
      available: -3,
      committed: 0,
      updatedAt: new Date("2026-11-20T10:00:00Z"),
    });
  });

  it("never reads a non-value as zero", () => {
    expect(classifyRead(null)).toEqual({ kind: "GONE" });
    expect(classifyRead(item({ tracked: false }))).toEqual({
      kind: "UNTRACKED",
    });
    expect(classifyRead(item({ inventoryLevel: null }))).toEqual({
      kind: "NOT_STOCKED",
    });
    expect(
      classifyRead(item({ inventoryLevel: level({ isActive: false }) })),
    ).toEqual({
      kind: "NOT_STOCKED",
    });
    expect(
      classifyRead(
        item({
          inventoryLevel: level({ location: { id: "l", isActive: false } }),
        }),
      ),
    ).toEqual({ kind: "LOCATION_INACTIVE" });
  });

  it("throws on an answer it cannot read, so the read changes nothing", () => {
    for (const bad of [
      {},
      item({ tracked: "yes" }),
      item({
        inventoryLevel: level({
          quantities: [{ name: "available", quantity: 1 }],
        }),
      }),
      item({
        inventoryLevel: level({
          quantities: [
            { name: "available", quantity: 1.5 },
            { name: "committed", quantity: 0 },
          ],
        }),
      }),
      item({ inventoryLevel: level({ location: null }) }),
    ])
      expect(() => classifyRead(bad)).toThrow(
        expect.objectContaining({ code: "PARTIAL_GRAPHQL_ERROR" }),
      );
  });
});

describe("sides", () => {
  const pair = { sourceShop: "a.myshopify.com", targetShop: "b.myshopify.com" };
  it("come from the shop, never from the column", () => {
    const reversed = {
      sourceShopDomain: "b.myshopify.com",
      sourceProductGid: "gid://shopify/Product/2",
      targetShopDomain: "a.myshopify.com",
      targetProductGid: "gid://shopify/Product/1",
    };
    expect(productSides(reversed, pair)).toEqual({
      A: { shop: "a.myshopify.com", productGid: "gid://shopify/Product/1" },
      B: { shop: "b.myshopify.com", productGid: "gid://shopify/Product/2" },
    });
    expect(
      variantSides(
        {
          sourceShopDomain: "b.myshopify.com",
          sourceVariantGid: "v2",
          sourceInventoryGid: "i2",
          targetShopDomain: "a.myshopify.com",
          targetVariantGid: "v1",
          targetInventoryGid: null,
        },
        pair,
      ).A,
    ).toEqual({
      shop: "a.myshopify.com",
      variantGid: "v1",
      inventoryGid: null,
    });
    expect(
      locationSides(
        {
          sourceShopDomain: "a.myshopify.com",
          sourceLocationGid: "l1",
          targetShopDomain: "b.myshopify.com",
          targetLocationGid: "l2",
        },
        pair,
      ).B.locationGid,
    ).toBe("l2");
  });
  it("refuse a row that does not belong to the pair", () => {
    expect(() => sideOfShop(pair, "c.myshopify.com")).toThrow(
      expect.objectContaining({ code: "PAIR_MISMATCH" }),
    );
    expect(() =>
      locationSides(
        {
          sourceShopDomain: "a.myshopify.com",
          sourceLocationGid: "l1",
          targetShopDomain: "a.myshopify.com",
          targetLocationGid: "l2",
        },
        pair,
      ),
    ).toThrow(expect.objectContaining({ code: "PAIR_MISMATCH" }));
  });
});

describe("run mode and writing mode", () => {
  const now = new Date("2026-11-26T12:00:00Z");
  const pair = (
    overrides: Partial<PairAutomationState> = {},
  ): PairAutomationState => ({
    status: "ON",
    pauseReason: null,
    pausedFrom: null,
    pausedAt: null,
    manualUntil: null,
    stockStop: null,
    needsRebaseline: false,
    ...overrides,
  });
  const all: Switches = {
    SYNC: true,
    INVENTORY: true,
    AUTOMATIC: true,
    DELETE: false,
  };
  const off = (...gates: (keyof Switches)[]) =>
    Object.fromEntries(
      Object.entries(all).map(([gate, on]) => [
        gate,
        on && !gates.includes(gate as keyof Switches),
      ]),
    ) as Switches;
  const automatic = {
    trigger: { trigger: "automatic" as const },
    writes: true,
  };
  const owner = (ownerAt = now) => ({
    trigger: { trigger: "owner" as const, ownerAt },
    writes: true,
  });
  const pausedByOwner = pair({
    status: "PAUSED",
    pauseReason: "OWNER",
    pausedFrom: "ON",
    pausedAt: new Date(now.getTime() - 60_000),
  });

  it("claims no job on an OFF pair, or with none, and claims every job while watching", () => {
    expect(jobMode(null, all, automatic)).toEqual({
      claim: false,
      writing: false,
    });
    expect(jobMode(pair({ status: "OFF" }), all, owner())).toEqual({
      claim: false,
      writing: false,
    });
    expect(jobMode(pair({ status: "OBSERVING" }), all, automatic)).toEqual({
      claim: true,
      writing: false,
    });
  });

  it("on an ON pair, follows the switches and the trigger", () => {
    expect(jobMode(pair(), all, automatic)).toEqual({
      claim: true,
      writing: "automatic",
    });
    expect(jobMode(pair(), all, owner())).toEqual({
      claim: true,
      writing: "owner",
    });
    // SYNC off: no product job is claimed, because each one ends in a write.
    expect(jobMode(pair(), off("SYNC"), owner())).toEqual({
      claim: false,
      writing: false,
    });
    expect(
      jobMode(pair(), off("SYNC"), { ...automatic, writes: false }),
    ).toEqual({ claim: true, writing: false });
    // AUTOMATIC off: only an owner's job, which is its own window.
    expect(jobMode(pair(), off("AUTOMATIC"), automatic)).toEqual({
      claim: false,
      writing: false,
    });
    expect(jobMode(pair(), off("AUTOMATIC"), owner())).toEqual({
      claim: true,
      writing: "owner",
    });
    // A stock stop does not stop the product lane.
    expect(
      jobMode(pair({ stockStop: "MANY_SMALL_EDITS" }), all, automatic).claim,
    ).toBe(true);
  });

  it("while paused by the owner, runs only owner jobs started after the pause", () => {
    expect(jobMode(pausedByOwner, all, automatic)).toEqual({
      claim: false,
      writing: false,
    });
    expect(jobMode(pausedByOwner, all, owner())).toEqual({
      claim: true,
      writing: "owner",
    });
    expect(
      jobMode(pausedByOwner, all, owner(new Date(now.getTime() - 120_000))),
    ).toEqual({
      claim: false,
      writing: false,
    });
    expect(
      jobMode(pair({ ...pausedByOwner, pausedFrom: "OBSERVING" }), all, owner())
        .claim,
    ).toBe(false);
    expect(
      jobMode(pair({ ...pausedByOwner, pauseReason: "SCOPE" }), all, owner())
        .claim,
    ).toBe(false);
  });

  it("for a stock key, claims nothing under a stop or a pending re-baseline, owner windows included", () => {
    const window = { manualUntil: new Date(now.getTime() + 60_000) };
    expect(
      keyMode(pair({ stockStop: "MANY_SMALL_EDITS" }), all, window, now).claim,
    ).toBe(false);
    expect(
      keyMode(
        pair({ needsRebaseline: true, status: "OBSERVING" }),
        all,
        window,
        now,
      ).claim,
    ).toBe(false);
    expect(
      keyMode(pair({ status: "OBSERVING" }), all, { manualUntil: null }, now),
    ).toEqual({ claim: true, writing: false });
    expect(keyMode(pair(), all, { manualUntil: null }, now)).toEqual({
      claim: true,
      writing: "automatic",
    });
    expect(
      keyMode(pair(), off("INVENTORY"), { manualUntil: null }, now),
    ).toEqual({ claim: true, writing: false });
    expect(
      keyMode(pair(), off("AUTOMATIC"), { manualUntil: null }, now),
    ).toEqual({ claim: false, writing: false });
    expect(keyMode(pair(), off("AUTOMATIC"), window, now)).toEqual({
      claim: true,
      writing: "owner",
    });
    expect(
      keyMode(pair(), off("AUTOMATIC"), { manualUntil: null }, now, true),
    ).toEqual({ claim: true, writing: "owner" });
    expect(
      keyMode(
        pair({ manualUntil: window.manualUntil }),
        off("AUTOMATIC"),
        { manualUntil: null },
        now,
      ).writing,
    ).toBe("owner");
    expect(keyMode(pausedByOwner, all, window, now)).toEqual({
      claim: true,
      writing: "owner",
    });
    expect(
      keyMode(pausedByOwner, all, { manualUntil: null }, now, true).claim,
    ).toBe(false);
    expect(
      keyMode(
        pair({ status: "PAUSED", pauseReason: "SCOPE" }),
        all,
        window,
        now,
      ).claim,
    ).toBe(false);
  });
});

describe("job operations", () => {
  it("list every writer once, holding only the approved plan on a lost lease", () => {
    expect(WRITE_OPERATIONS).toEqual({
      PRODUCT_COPY: "RECOVER_RETRY",
      PRODUCT_PASS: "RECOVER_RETRY",
      PRODUCT_PUBLISH: "RECOVER_RETRY",
      PRODUCT_DELETE: "RECOVER_RETRY",
      NEW_PRODUCT: "RECOVER_RETRY",
      FIRST_COPY_FEED: "RECOVER_RETRY",
      APPLY_PREVIEW: "RECOVER_HOLD",
      AUTO_PREVIEW: "RECOVER_RETRY",
    });
    expect(isRunModeGated({ operation: "MEDIA_FOLLOWUP", linkId: "l" })).toBe(
      true,
    );
    expect(isRunModeGated({ operation: "CATALOG_SWEEP", linkId: null })).toBe(
      true,
    );
    expect(
      isRunModeGated({ operation: "SWITCH_ON_PREVIEW", linkId: null }),
    ).toBe(false);
    expect(isRunModeGated({ operation: "CATALOG_IMPORT", linkId: null })).toBe(
      false,
    );
  });

  it("key a job by its round, and an owner's re-run by its audit row", () => {
    expect(jobKeys.copy("l1", 2)).toBe("copy:l1:2");
    expect(jobKeys.publish("l1", 2)).toBe("publish:l1:2");
    expect(jobKeys.delete("l1", new Date(1_000))).toBe("delete:l1:1000");
    expect(jobKeys.deleteNow("l1", "a9")).toBe("delete:l1:now:a9");
    expect(jobKeys.byOwner(jobKeys.pass("l1", 3n), "a9")).toBe(
      "pass:l1:3:owner:a9",
    );
  });

  it("read the trigger from the payload, automatic unless it says owner", () => {
    expect(jobTrigger(null)).toEqual({ trigger: "automatic" });
    expect(
      jobTrigger({ trigger: "owner", ownerAt: "2026-11-26T12:00:00.000Z" }),
    ).toEqual({
      trigger: "owner",
      ownerAt: new Date("2026-11-26T12:00:00.000Z"),
    });
    expect(jobTrigger({ trigger: "OWNER" })).toEqual({ trigger: "automatic" });
  });

  it("wait 60 s after a would-write stop, doubling to five minutes", () => {
    expect([0, 1, 2, 3, 4, 9].map(wouldWriteDelay)).toEqual([
      60_000, 120_000, 240_000, 300_000, 300_000, 300_000,
    ]);
  });
});

describe("request lanes", () => {
  const budget = {
    currentlyAvailable: 400,
    maximumAvailable: 1000,
    restoreRate: 50,
    at: 0,
  };
  it("keep 30% of the bucket for the stock lane", () => {
    // 400 left: a 200-point stock read runs, a catalog read of 200 waits for 300 + 200.
    expect(budgetWait(budget, 200, "stock", 0)).toBe(0);
    expect(budgetWait(budget, 200, "catalog", 0)).toBe(2000);
    expect(budgetWait(budget, 200, "catalog", 2000)).toBe(0);
    expect(
      budgetWait({ ...budget, currentlyAvailable: 0 }, 900, "stock", 0),
    ).toBe(18_000);
    expect(budgetWait(undefined, 900, "catalog", 0)).toBe(0);
    expect(
      budgetWait({ ...budget, currentlyAvailable: 0 }, 10_000, "catalog", 0),
    ).toBe(25_000);
  });
});
