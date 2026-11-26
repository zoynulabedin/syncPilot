import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import prisma from "../../../app/db.server";
import { saveMapping } from "../../../app/services/control-plane.server";
import {
  pauseAllForRestore,
  pausePair,
  resumePair,
  turnOffPair,
} from "../../../app/services/pair-controls.server";
import {
  acceptStock,
  answerStockWrite,
  rebaselineStockKey,
  retryStock,
  setBothStock,
} from "../../../app/services/stock-actions.server";
import {
  checkIntegrity,
  recoverPair,
  stockTestHooks,
} from "../../../app/services/stock-lane.server";
import { useSimulatedClock } from "../simulated-clock";
import { gid, linkedProduct } from "../two-way-fixtures";
import { fake } from "./fake-shopify";
import {
  HOUR,
  MINUTE,
  SECOND,
  allOn,
  ownerOf,
  world,
  type World,
  retireWorlds,
} from "./harness";

const flags = vi.hoisted(() => ({ crashAfterResume: false }));

vi.mock(
  "../../../app/services/shopify-client.server",
  async () => (await import("./fake-shopify")).shopifyClientMock,
);
// A crash right after Resume's commit: the recovery that follows it never runs.
vi.mock("../../../app/services/stock-lane.server", async (importOriginal) => {
  const lane =
    await importOriginal<
      typeof import("../../../app/services/stock-lane.server")
    >();
  return {
    ...lane,
    recoverPair: async (...args: Parameters<typeof lane.recoverPair>) => {
      if (flags.crashAfterResume) {
        flags.crashAfterResume = false;
        throw new Error("The process stopped after Resume's commit");
      }
      return lane.recoverPair(...args);
    },
  };
});

const automationOf = (w: World) =>
  prisma.pairAutomation.findUniqueOrThrow({
    where: { id: w.f.automation!.id },
  });

/**
 * The package 2 review findings, each as the scenario that showed it, on real code and
 * real PostgreSQL with the two-store fake (section 13).
 */
describe.skipIf(!process.env.TEST_DATABASE_URL)("stock review findings", () => {
  vi.setConfig({ testTimeout: 300_000 });
  const clock = useSimulatedClock();
  let restore: () => void;
  beforeEach(() => {
    fake.reset();
    restore = allOn();
  });
  afterEach(() => {
    stockTestHooks.crash = null;
    flags.crashAfterResume = false;
    restore();
  });
  afterAll(async () => {
    await retireWorlds();
    await prisma.$disconnect();
  });

  /** One loop step a second, `n` times; returns how many keys were claimed. */
  const steps = async (w: World, n: number) => {
    let claims = 0;
    for (let i = 0; i < n; i++) {
      claims += (await w.step()).worked;
      await clock.advance(SECOND);
      await w.sync();
    }
    return claims;
  };

  /** A write in flight when B goes down, then past the key window, B's number moved: ambiguous. */
  const ambiguousWrite = async (w: World) => {
    await clock.advance(2 * MINUTE);
    await w.sync();
    fake.applyFaults = [{ shop: w.f.b, fault: "LOSE_RESPONSE" }];
    stockTestHooks.crash = (point) => {
      if (point === "write:after-send") fake.store(w.f.b).down = true;
    };
    w.sell("A", 10);
    await w.run(5 * SECOND, { idleStepMs: SECOND });
    stockTestHooks.crash = null;
    await w.run(2 * HOUR, { idleStepMs: 30 * MINUTE });
    fake.sell(w.f.b, w.keys[0].item.B, w.location.B, 1, { lose: true });
    await clock.advance(38 * HOUR);
    fake.store(w.f.b).down = false;
    await w.run(30 * MINUTE, { idleStepMs: 5 * MINUTE });
    expect((await w.ops())[0].status).toBe("AMBIGUOUS");
    expect((await w.sideRow("B")).status).toBe("BLOCKED_AMBIGUOUS");
  };

  describe("finding 1: a side owed a read that is no longer dirty", () => {
    it("items deleted in B during the large wait on 25 keys stop waiting, and a sale on another key crosses", async () => {
      const w = await world(clock);
      for (let i = 0; i < 25; i++) await w.addKey(30);
      const busy = 25;
      await w.addKey(100);
      for (let i = 0; i < 25; i++) w.type("B", 0, i);
      // The first reads see the large decrease and start the 60 s wait.
      await steps(w, 10);
      expect((await w.sideRow("B", 0)).largeSince).not.toBeNull();
      for (let i = 0; i < 25; i++)
        fake.store(w.f.b).items.delete(w.keys[i].item.B);
      await clock.advance(70 * SECOND);
      await w.sync();
      await steps(w, 10);
      for (const index of [0, 24]) {
        expect(await w.sideRow("B", index)).toMatchObject({
          status: "GONE",
          needRead: false,
          largeSince: null,
          largeDelta: null,
        });
        expect((await w.key(index)).wakeAt).toBeNull();
      }
      w.sell("A", 10, busy);
      await steps(w, 20);
      expect([w.available("A", busy), w.available("B", busy)]).toEqual([
        90, 90,
      ]);
    });

    it("Resume with store A's numbers on a side held large writes B, and the key goes quiet", async () => {
      const w = await world(clock);
      for (let i = 0; i < 6; i++) await w.addKey(100);
      for (let i = 0; i < 6; i++) w.type("B", 40, i);
      await w.run(2 * MINUTE);
      expect(await w.sideRow("B", 0)).toMatchObject({
        status: "HELD_LARGE",
        needRead: true,
      });
      await pauseAllForRestore();
      await resumePair(ownerOf(w), { stockNumbers: "A" });
      const claims = await steps(w, 60);
      for (let i = 0; i < 6; i++) {
        const key = await w.key(i);
        expect(key).toMatchObject({
          agreed: 100,
          rebaselineFrom: null,
          wakeAt: null,
        });
        expect(key.sides[1]).toMatchObject({ needRead: false, seen: 100 });
        expect([w.available("A", i), w.available("B", i)]).toEqual([100, 100]);
      }
      // A few passes per key, not one every second.
      expect(claims).toBeLessThan(100);
    });

    it("keys that keep waking with nothing to do cannot shut a sale on another key out of the claim", async () => {
      const w = await world(clock);
      // 25 low-stock keys: Resume takes store A's numbers, but their B items are gone,
      // so each pass reads A again and waits for B.
      for (let i = 0; i < 25; i++) await w.addKey(5);
      const busy = 25;
      await w.addKey(100);
      for (let i = 0; i < 25; i++)
        fake.store(w.f.b).items.delete(w.keys[i].item.B);
      await pauseAllForRestore();
      await resumePair(ownerOf(w), { stockNumbers: "A" });
      await steps(w, 5);
      w.sell("A", 10, busy);
      await steps(w, 30);
      expect([w.available("A", busy), w.available("B", busy)]).toEqual([
        90, 90,
      ]);
      expect((await w.key(busy)).agreed).toBe(90);
      // The waiting keys read A about once a minute, not on every pass.
      const reads = fake.calls.filter(
        (c) =>
          c.operation === "SyncPilotStockRead" &&
          c.shop === w.f.a &&
          (c.variables.itemIds as string[]).includes(w.keys[0].item.A),
      );
      expect(reads.length).toBeLessThan(8);
    });
  });

  it("finding 2: both stores held; Accept on A resolves A's row only, and B stays held with its row", async () => {
    const w = await world(clock);
    await w.addKey(100);
    w.type("A", 50);
    await w.run(2 * SECOND, { idleStepMs: 500 });
    w.type("B", 50);
    await w.run(3 * MINUTE);
    const rows = async () =>
      Object.fromEntries(
        (await w.conflicts("STOCK_HELD")).map((row) => [row.field, row.status]),
      );
    expect(await rows()).toEqual({ A: "OPEN", B: "OPEN" });
    await acceptStock(ownerOf(w), { keyId: w.keys[0].id, side: "A" });
    await w.run(2 * MINUTE);
    expect(await rows()).toEqual({ A: "RESOLVED", B: "OPEN" });
    expect((await w.sideRow("B")).status).toBe("HELD_LARGE");
  });

  it("finding 4: INVALID_LOCATION while the read shows an active level: one write, then blocked; Retry blocks again on the same code", async () => {
    const w = await world(clock);
    await w.addKey(100);
    const original = fake.request.bind(fake);
    let sends = 0;
    fake.request = async (shop, document, variables, options) => {
      if (shop === w.f.b && document.includes("SyncPilotStockApply")) {
        sends++;
        return {
          inventoryAdjustQuantities: {
            inventoryAdjustmentGroup: null,
            userErrors: [
              { code: "INVALID_LOCATION", field: null, message: "x" },
            ],
          },
        };
      }
      return original(shop, document, variables, options);
    };
    try {
      w.sell("A", 10);
      await w.run(MINUTE, { idleStepMs: SECOND });
      expect(sends).toBe(1);
      expect((await w.sideRow("B")).status).toBe("BLOCKED_INVALID_LOCATION");
      await retryStock(ownerOf(w), { keyId: w.keys[0].id, side: "B" });
      await w.run(MINUTE, { idleStepMs: SECOND });
      expect(sends).toBe(2);
      expect((await w.sideRow("B")).status).toBe("BLOCKED_INVALID_LOCATION");
    } finally {
      fake.request = original;
    }
  });

  it("finding 5: a switch closed mid-settle: the key waits a minute between tries, not a claim every pass", async () => {
    const w = await world(clock);
    await w.addKey(100);
    let flipped = false;
    stockTestHooks.crash = (point) => {
      if (point === "write:before-send" && !flipped) {
        flipped = true;
        process.env.INVENTORY_WRITE_ENABLED = "false";
      }
    };
    w.sell("A", 10);
    await steps(w, 10);
    stockTestHooks.crash = null;
    expect((await w.ops())[0].status).toBe("SENT");
    expect(await steps(w, 30)).toBeLessThanOrEqual(2);
    process.env.INVENTORY_WRITE_ENABLED = "true";
    await w.run(2 * MINUTE);
    expect((await w.ops()).map((op) => op.status)).toEqual(["APPLIED"]);
    expect(w.available("B")).toBe(90);
  });

  describe("finding 6: the nightly check holds no healthy key", () => {
    it("with the nightly check on, a 40 hour outage with a write in flight is not held; the write then resolves", async () => {
      const w = await world(clock);
      await w.addKey(100);
      await prisma.pairAutomation.update({
        where: { id: w.f.automation!.id },
        data: { sweepState: { nightly: new Date(fake.now()).toISOString() } },
      });
      fake.applyFaults = [{ shop: w.f.b, fault: "LOSE_RESPONSE" }];
      stockTestHooks.crash = (point) => {
        if (point === "write:after-send") fake.store(w.f.b).down = true;
      };
      w.sell("A", 10);
      await w.run(5 * SECOND, { idleStepMs: SECOND });
      stockTestHooks.crash = null;
      await clock.advance(24 * HOUR + MINUTE);
      await w.sync();
      const before = (await automationOf(w)).sweepState as {
        nightly: string;
      };
      await w.step();
      const after = (await automationOf(w)).sweepState as {
        nightly: string;
      };
      // The check ran, while B was still down and the write past its window.
      expect(after.nightly).not.toBe(before.nightly);
      expect((await w.ops())[0].status).toBe("SENT");
      expect(await w.events("HELD")).toHaveLength(0);
      expect((await w.key()).sides.map((s) => s.status)).not.toContain(
        "LEDGER_INCONSISTENT",
      );
      fake.store(w.f.b).down = false;
      await w.run(30 * MINUTE, { idleStepMs: 5 * MINUTE });
      expect((await w.ops())[0].status).toBe("ASSUMED_APPLIED");
      expect([w.available("A"), w.available("B")]).toEqual([90, 90]);
    });

    it("keys waiting in a backlog after Resume are not unclaimed; one key due that long with no backlog is", async () => {
      const w = await world(clock);
      for (let i = 0; i < 30; i++) await w.addKey(10);
      // Every key due for 11 minutes, none claimed yet, as after Resume on a large catalog.
      await prisma.stockKey.updateMany({
        where: { storePairId: w.f.pair.id },
        data: { wakeAt: new Date(fake.now() - 11 * MINUTE) },
      });
      expect(await checkIntegrity(w.f.pair.id)).toEqual([]);
      await prisma.stockKey.updateMany({
        where: { storePairId: w.f.pair.id, id: { not: w.keys[0].id } },
        data: { wakeAt: null },
      });
      expect(await checkIntegrity(w.f.pair.id)).toEqual([
        { keyId: w.keys[0].id, reason: "UNCLAIMED" },
      ]);
    });
  });

  it("finding 7: Resume with a store's numbers keeps a side BLOCKED_AMBIGUOUS; Set both closes it, and Turn off is allowed", async () => {
    const w = await world(clock);
    await w.addKey(100);
    await ambiguousWrite(w);
    await pauseAllForRestore();
    await resumePair(ownerOf(w), { stockNumbers: "A" });
    expect((await w.sideRow("B")).status).toBe("BLOCKED_AMBIGUOUS");
    await w.run(MINUTE);
    await setBothStock(ownerOf(w), { keyId: w.keys[0].id, quantity: 50 });
    expect((await w.ops())[0].status).toBe("ASSUMED_NOT_APPLIED");
    expect(await w.sideRow("B")).toMatchObject({
      openOpId: null,
      status: "OK",
    });
    await w.run(3 * MINUTE);
    expect(w.available("A")).toBe(w.available("B"));
    await pausePair(ownerOf(w));
    await expect(turnOffPair(ownerOf(w))).resolves.toMatchObject({
      keys: 1,
    });

    // A side an older Resume left OK with its AMBIGUOUS op: Set both closes that op too.
    const old = await world(clock);
    await old.addKey(100);
    await ambiguousWrite(old);
    await prisma.stockKeySide.update({
      where: { id: old.keys[0].side.B },
      data: { status: "OK" },
    });
    await setBothStock(ownerOf(old), {
      keyId: old.keys[0].id,
      quantity: 60,
    });
    expect((await old.ops())[0].status).toBe("ASSUMED_NOT_APPLIED");
    expect(await old.sideRow("B")).toMatchObject({
      openOpId: null,
      needsAnchor: true,
    });
    await old.run(3 * MINUTE);
    expect([old.available("A"), old.available("B")]).toEqual([60, 60]);
  });

  it("finding 8: Use B's on a HELD_BASELINE key that has a seed side and no settledAt takes B's number", async () => {
    const w = await world(clock);
    const key = await w.addKey({ A: 9, B: 4 });
    await prisma.stockKey.update({
      where: { id: key.id },
      data: {
        state: "SEEDING",
        seedSide: "A",
        seedKnownOther: null,
        agreed: null,
        settledAt: null,
        wakeAt: new Date(fake.now()),
      },
    });
    await w.run(MINUTE);
    expect((await w.key()).sides.map((s) => s.status)).toEqual([
      "HELD_BASELINE",
      "HELD_BASELINE",
    ]);
    await expect(
      rebaselineStockKey(ownerOf(w), { keyId: key.id, winner: "B" }),
    ).resolves.toEqual({ winner: "B" });
    await w.run(MINUTE);
    expect([w.available("A"), w.available("B")]).toEqual([4, 4]);
  });

  it("finding 9: Did not land is refused after a resend that timed out or was throttled, and allowed after a real answer", async () => {
    const w = await world(clock);
    await w.addKey(100);
    fake.applyFaults = [{ shop: w.f.b, fault: "STALL", stallMs: 5 * HOUR }];
    w.sell("A", 10);
    await w.run(70 * MINUTE, { idleStepMs: 5 * MINUTE });
    expect(await w.conflicts("STOCK_STUCK")).toHaveLength(1);
    const notLanded = () =>
      answerStockWrite(ownerOf(w), {
        keyId: w.keys[0].id,
        side: "B",
        landed: false,
      });
    // Steps until the next same-key resend has met this fault.
    const resendMeets = async (
      fault: "LOSE_REQUEST" | "THROTTLE" | "SERVICE_UNAVAILABLE",
      code: string,
    ) => {
      fake.applyFaults = Array.from({ length: 1000 }, () => ({
        shop: w.f.b,
        fault,
      }));
      for (let i = 0; i < 60; i++) {
        await w.step();
        const [op] = await w.ops();
        if (op.lastErrorCode === code) return op;
        await clock.advance(10 * SECOND);
        await w.sync();
      }
      throw new Error(`No resend met ${fault}`);
    };
    for (const [fault, code] of [
      ["LOSE_REQUEST", "UNKNOWN_OUTCOME"],
      ["THROTTLE", "THROTTLED"],
    ] as const) {
      expect((await resendMeets(fault, code)).status).toBe("SENT");
      await expect(notLanded()).rejects.toThrow("may yet land");
    }
    expect(
      (await resendMeets("SERVICE_UNAVAILABLE", "SERVICE_UNAVAILABLE")).status,
    ).toBe("SENT");
    await expect(notLanded()).resolves.toEqual({
      status: "ASSUMED_NOT_APPLIED",
    });
  });

  it("finding 10: edits accepted inside a recovery window do not fire the pair stop just after it", async () => {
    const w = await world(clock, {
      limits: { largeAbs: 1000, pairStopFloor: 20 },
    });
    for (let i = 0; i < 25; i++) await w.addKey(50);
    await recoverPair(w.f.automation!);
    await w.run(9 * MINUTE, { idleStepMs: MINUTE });
    for (let i = 0; i < 20; i++) w.type("A", 49, i);
    await w.run(MINUTE);
    for (let i = 0; i < 20; i++) expect(w.available("B", i)).toBe(49);
    // The window has ended; one more small edit.
    await w.run(2 * MINUTE);
    w.type("A", 49, 20);
    await w.run(MINUTE);
    expect((await automationOf(w)).stockStop).toBeNull();
    expect(w.available("B", 20)).toBe(49);
  });

  it("finding 11: a new location on a large linked catalog opens every key, with no transaction past its time limit", async () => {
    const w = await world(clock);
    await pausePair(ownerOf(w));
    const { link } = await linkedProduct(w.f, { variants: 0 });
    const count = 3000;
    const tag = w.f.key;
    const item = (side: string, n: number) =>
      gid("InventoryItem", `loc-${side}-${n}-${tag}`);
    await prisma.variantMapping.createMany({
      data: Array.from({ length: count }, (_, n) => ({
        workspaceId: w.f.workspaceId,
        sourceShopDomain: w.f.a,
        sourceVariantGid: gid("ProductVariant", `loc-a-${n}-${tag}`),
        sourceInventoryGid: item("a", n),
        targetShopDomain: w.f.b,
        targetVariantGid: gid("ProductVariant", `loc-b-${n}-${tag}`),
        targetInventoryGid: item("b", n),
        productMappingId: link.id,
        verifiedAt: new Date(),
      })),
    });
    const n = 8_000_000 + Math.floor(Math.random() * 1_000_000);
    const location = { A: gid("Location", n), B: gid("Location", n + 1) };
    await prisma.locationSnapshot.createMany({
      data: [
        { shopDomain: w.f.a, locationGid: location.A, name: "A3" },
        { shopDomain: w.f.b, locationGid: location.B, name: "B3" },
      ],
    });
    for (let i = 0; i < count; i++) {
      fake.stock(w.f.a, item("a", i), location.A, 7);
      fake.stock(w.f.b, item("b", i), location.B, 7);
    }
    const mapping = await saveMapping(ownerOf(w), {
      kind: "LOCATION",
      sourceShop: w.f.a,
      sourceGid: location.A,
      targetShop: w.f.b,
      targetGid: location.B,
    });
    expect(
      await prisma.stockKey.count({
        where: { locationMappingId: mapping.id, state: "SEEDING" },
      }),
    ).toBe(count);
    expect(
      await prisma.stockKeySide.count({
        where: { stockKey: { locationMappingId: mapping.id } },
      }),
    ).toBe(2 * count);
  });

  describe("finding 12: the nightly check on a large pair, and a check that fails", () => {
    it("checks more than 32,767 keys", async () => {
      const w = await world(clock);
      const { variants } = await linkedProduct(w.f, { variants: 1 });
      const ids = Array.from({ length: 33_000 }, () => randomUUID());
      await prisma.stockKey.createMany({
        data: ids.map((id, n) => ({
          id,
          workspaceId: w.f.workspaceId,
          storePairId: w.f.pair.id,
          variantMappingId: `${variants[0].id}-${n}`,
          locationMappingId: w.locationId,
          state: "ACTIVE",
          agreed: 1,
        })),
      });
      await expect(checkIntegrity(w.f.pair.id)).resolves.toEqual([]);
      // Nothing of this pair is left for later files' loops.
      await prisma.stockKey.updateMany({
        where: { storePairId: w.f.pair.id },
        data: { state: "RETIRED" },
      });
    });

    it("a nightly check that fails saves its time, so it does not run again on every loop", async () => {
      const w = await world(clock);
      const key = await w.addKey(10);
      // A record the check cannot add up: its sum is out of the integer range.
      await prisma.stockEvent.createMany({
        data: [
          { kind: "SEED", agreedAfter: 10 },
          { kind: "OBSERVED_EDIT", delta: 2_000_000_000 },
          { kind: "OBSERVED_EDIT", delta: 2_000_000_000 },
        ].map((event) => ({
          ...event,
          workspaceId: w.f.workspaceId,
          stockKeyId: key.id,
        })),
      });
      await prisma.pairAutomation.update({
        where: { id: w.f.automation!.id },
        data: {
          sweepState: {
            nightly: new Date(fake.now() - 25 * HOUR).toISOString(),
          },
        },
      });
      await w.step();
      const state = (await automationOf(w)).sweepState as {
        nightly: string;
      };
      expect(
        Math.abs(new Date(state.nightly).getTime() - fake.now()),
      ).toBeLessThan(MINUTE);
      await clock.advance(SECOND);
      await w.sync();
      await w.step();
      expect(
        ((await automationOf(w)).sweepState as { nightly: string }).nightly,
      ).toBe(state.nightly);
    });
  });

  it("finding 14: a crash right after Resume's commit still re-baselines every key", async () => {
    const w = await world(clock);
    await w.addKey(100);
    const far = new Date(fake.now() + 365 * 24 * HOUR).toISOString();
    // No sweep runs in this world, so only a signal moves the key.
    await prisma.pairAutomation.update({
      where: { id: w.f.automation!.id },
      data: {
        sweepState: {
          rolling: { A: far, B: far },
          changed: { A: far, B: far },
          nightly: far,
        },
      },
    });
    const before = await w.key();
    w.sell("A", 10);
    await w.run(MINUTE);
    expect([w.available("A"), w.available("B")]).toEqual([90, 90]);
    // The database goes back to the backup taken before the sale.
    await prisma.stockKey.update({
      where: { id: before.id },
      data: { agreed: before.agreed },
    });
    for (const row of before.sides)
      await prisma.stockKeySide.update({
        where: { id: row.id },
        data: { seen: row.seen, seenCommitted: row.seenCommitted },
      });
    await pauseAllForRestore();
    flags.crashAfterResume = true;
    await expect(resumePair(ownerOf(w), { stockNumbers: "A" })).rejects.toThrow(
      "after Resume's commit",
    );
    expect((await automationOf(w)).status).toBe("ON");
    await w.run(2 * MINUTE);
    expect(await w.key()).toMatchObject({ agreed: 90, rebaselineFrom: null });
    w.sell("B", 5);
    await w.run(2 * MINUTE);
    expect([w.available("A"), w.available("B")]).toEqual([85, 85]);
  });
});
