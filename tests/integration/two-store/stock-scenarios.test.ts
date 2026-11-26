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
import { useSimulatedClock } from "../simulated-clock";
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
import {
  acceptStock,
  clearStockStop,
  rejectStock,
  setBothStock,
} from "../../../app/services/stock-actions.server";

vi.mock(
  "../../../app/services/shopify-client.server",
  async () => (await import("./fake-shopify")).shopifyClientMock,
);

/**
 * The named stock scenarios of section 13, against real code and real PostgreSQL. The
 * end states are the brief's; the ones marked "known limit" show what this design
 * cannot do, so a change that "fixes" them silently is noticed too.
 */
describe.skipIf(!process.env.TEST_DATABASE_URL)("named stock scenarios", () => {
  vi.setConfig({ testTimeout: 300_000 });
  const clock = useSimulatedClock();
  let restore: () => void;
  beforeEach(() => {
    fake.reset();
    restore = allOn();
  });
  afterEach(() => restore());
  afterAll(async () => {
    await retireWorlds();
    await prisma.$disconnect();
  });

  const settled = async (w: World, ms = 3 * MINUTE) => {
    await w.run(ms);
    return [w.available("A"), w.available("B")];
  };

  it("A sells 10 from 100: 90/90 with one write", async () => {
    const w = await world(clock);
    await w.addKey(100);
    w.sell("A", 10);
    expect(await settled(w)).toEqual([90, 90]);
    expect(w.writes()).toBe(1);
    expect(await w.invariants()).toEqual([]);
  });

  it("a simultaneous sale in both stores: 98/98 with two writes", async () => {
    const w = await world(clock);
    await w.addKey(100);
    w.sell("A", 1);
    w.sell("B", 1);
    expect(await settled(w)).toEqual([98, 98]);
    expect(w.writes()).toBe(2);
    expect(await w.invariants()).toEqual([]);
  });

  it("the last unit sold in both, then a restock of 5 in A: -1/-1 oversold, then 4/4", async () => {
    const w = await world(clock);
    await w.addKey(1);
    w.sell("A", 1);
    w.sell("B", 1);
    expect(await settled(w)).toEqual([-1, -1]);
    expect((await w.key()).oversold).toBe(true);
    expect(await w.events("OVERSOLD")).toHaveLength(1);
    w.type("A", 4);
    expect(await settled(w)).toEqual([4, 4]);
    expect((await w.key()).oversold).toBe(false);
  });

  it("the same with negatives refused, CLAMP from the start: 0/0 keeping the debt, then 4/4", async () => {
    const w = await world(clock, { targetMode: "CLAMP" });
    fake.assumptions.refuseNegative = true;
    await w.addKey(1);
    w.sell("A", 1);
    w.sell("B", 1);
    expect(await settled(w)).toEqual([0, 0]);
    expect((await w.key()).agreed).toBe(-1);
    w.type("A", 5);
    expect(await settled(w)).toEqual([4, 4]);
  });

  it("both typed 80 from 100, 0.5 s apart, is a known limit at 60/60; 3 s apart ends 80/80", async () => {
    const close = await world(clock);
    await close.addKey(100);
    // Both entries land before the app's write reaches B.
    close.type("A", 80);
    close.type("B", 80);
    expect(await settled(close)).toEqual([60, 60]);

    const apart = await world(clock);
    await apart.addKey(100);
    apart.type("A", 80);
    await apart.run(3 * SECOND);
    apart.type("B", 80);
    expect(await settled(apart)).toEqual([80, 80]);
  });

  it("fixing the same shelf a minute apart, both 80: 80/80 with one write", async () => {
    const w = await world(clock);
    await w.addKey(100);
    w.type("A", 80);
    await w.run(MINUTE);
    w.type("B", 80);
    expect(await settled(w)).toEqual([80, 80]);
    expect(w.writes()).toBe(1);
  });

  it("an order of 60 from 100 crosses at once, 40/40 in under 5 s", async () => {
    const w = await world(clock);
    await w.addKey(100);
    w.sell("A", 60);
    await w.run(5 * SECOND, { idleStepMs: 250 });
    expect([w.available("A"), w.available("B")]).toEqual([40, 40]);
  });

  it("restocks of +500 and +5000 pass after their 60 s wait: 540/540 and 5040/5040", async () => {
    for (const to of [540, 5040]) {
      const w = await world(clock);
      await w.addKey(40);
      w.type("A", to);
      await w.run(30 * SECOND, { idleStepMs: SECOND });
      expect(w.available("B")).toBe(40);
      expect(await settled(w)).toEqual([to, to]);
      expect(await w.conflicts("STOCK_HELD")).toHaveLength(0);
    }
  });

  it("B set to 0 from 40 or from 500 crosses after 60 s (known limit)", async () => {
    for (const from of [40, 500]) {
      const w = await world(clock);
      await w.addKey(from);
      w.type("B", 0);
      expect(await settled(w)).toEqual([0, 0]);
    }
  });

  it("a hand edit racing a write: A sells 10, B typed 150, ends 140/140", async () => {
    const w = await world(clock, { limits: { largeAbs: 1000 } });
    await w.addKey(100);
    // The typed 150 lands in B before the app's write of the sale does.
    w.sell("A", 10);
    w.type("B", 150);
    expect(await settled(w)).toEqual([140, 140]);
  });

  it("both written 50 by a bulk tool: held on both sides, and Set both 50 gives 50/50", async () => {
    const w = await world(clock);
    await w.addKey(100);
    w.type("A", 50);
    w.type("B", 50);
    await w.run(3 * MINUTE);
    const key = await w.key();
    expect(key.sides.map((s) => s.status)).toEqual([
      "HELD_LARGE",
      "HELD_LARGE",
    ]);
    expect(await w.conflicts("STOCK_HELD")).toHaveLength(2);
    await setBothStock(ownerOf(w), { keyId: w.keys[0].id, quantity: 50 });
    expect(await settled(w)).toEqual([50, 50]);
    expect(
      (await w.conflicts("STOCK_HELD")).every(
        (row) => row.status === "RESOLVED",
      ),
    ).toBe(true);
  });

  it("60 of 100 keys zeroed in A: none reaches B, all held, Reject restores every one", async () => {
    const w = await world(clock);
    for (let i = 0; i < 100; i++) await w.addKey(30);
    for (let i = 0; i < 60; i++) w.type("A", 0, i);
    await w.run(3 * MINUTE);
    for (let i = 0; i < 60; i++) expect(w.available("B", i)).toBe(30);
    const held = await prisma.stockKeySide.count({
      where: {
        side: "A",
        status: "HELD_LARGE",
        stockKey: { storePairId: w.f.pair.id },
      },
    });
    expect(held).toBe(60);
    await rejectStock(ownerOf(w), {
      items: w.keys.slice(0, 60).map((key) => ({ keyId: key.id, side: "A" })),
    });
    await w.run(3 * MINUTE);
    for (let i = 0; i < 60; i++)
      expect([w.available("A", i), w.available("B", i)]).toEqual([30, 30]);
  });

  it("40 of 200 keys +20 from 2 all cross, and an unrelated sale crosses meanwhile", async () => {
    const w = await world(clock);
    for (let i = 0; i < 200; i++) await w.addKey(2);
    for (let i = 0; i < 40; i++) w.type("A", 22, i);
    w.sell("B", 1, 150);
    await w.run(4 * MINUTE);
    for (let i = 0; i < 40; i++) expect(w.available("B", i)).toBe(22);
    expect(w.available("A", 150)).toBe(1);
  });

  it("20 of 30 zeroed: none copied; 20 of 30 +20: all 20 cross", async () => {
    const zeroed = await world(clock);
    for (let i = 0; i < 30; i++) await zeroed.addKey(25);
    for (let i = 0; i < 20; i++) zeroed.type("A", 0, i);
    await zeroed.run(3 * MINUTE);
    for (let i = 0; i < 20; i++) expect(zeroed.available("B", i)).toBe(25);

    const restocked = await world(clock);
    for (let i = 0; i < 30; i++) await restocked.addKey(25);
    for (let i = 0; i < 20; i++) restocked.type("A", 45, i);
    await restocked.run(3 * MINUTE);
    for (let i = 0; i < 20; i++) expect(restocked.available("B", i)).toBe(45);
  });

  it("a flash sale, 3 orders on each of 100 keys: all right, no stop", async () => {
    const w = await world(clock);
    for (let i = 0; i < 100; i++) await w.addKey(50);
    for (let i = 0; i < 100; i++)
      for (let n = 0; n < 3; n++) w.sell(n % 2 ? "B" : "A", 1, i);
    await w.run(5 * MINUTE);
    for (let i = 0; i < 100; i++)
      expect([w.available("A", i), w.available("B", i)]).toEqual([47, 47]);
    const automation = await prisma.pairAutomation.findUniqueOrThrow({
      where: { id: w.f.automation!.id },
    });
    expect(automation.stockStop).toBeNull();
  });

  it("B set to 40 on 6 keys and held; B sells 3 and A sells 2 of one key while held; Reject: 95/95", async () => {
    const w = await world(clock);
    for (let i = 0; i < 6; i++) await w.addKey(100);
    for (let i = 0; i < 6; i++) w.type("B", 40, i);
    await w.run(2 * MINUTE);
    expect((await w.sideRow("B", 0)).status).toBe("HELD_LARGE");
    w.sell("B", 3, 0);
    w.sell("A", 2, 0);
    await w.run(MINUTE);
    await rejectStock(ownerOf(w), { keyId: w.keys[0].id, side: "B" });
    await w.run(2 * MINUTE);
    expect([w.available("A", 0), w.available("B", 0)]).toEqual([95, 95]);
  });

  it("an order of 2 lands on one key during the 60 s wait; held; Reject keeps the order: 98/98", async () => {
    const w = await world(clock);
    for (let i = 0; i < 6; i++) await w.addKey(100);
    for (let i = 0; i < 6; i++) w.type("B", 40, i);
    await w.run(20 * SECOND, { idleStepMs: 5 * SECOND });
    w.sell("B", 2, 0);
    await w.run(2 * MINUTE);
    expect((await w.sideRow("B", 0)).status).toBe("HELD_LARGE");
    await rejectStock(ownerOf(w), { keyId: w.keys[0].id, side: "B" });
    await w.run(2 * MINUTE);
    expect([w.available("A", 0), w.available("B", 0)]).toEqual([98, 98]);
  });

  it("held on 6 keys, Accept; one key reads untracked, comes back, sells 3 before the app looks: 37/37", async () => {
    const w = await world(clock);
    for (let i = 0; i < 6; i++) await w.addKey(100);
    for (let i = 0; i < 6; i++) w.type("B", 40, i);
    await w.run(2 * MINUTE);
    await acceptStock(ownerOf(w), {
      items: w.keys.map((key) => ({ keyId: key.id, side: "B" })),
    });
    await w.run(MINUTE);
    expect([w.available("A", 0), w.available("B", 0)]).toEqual([40, 40]);
    fake.track(w.f.b, w.keys[0].item.B, false);
    await w.run(MINUTE);
    expect((await w.sideRow("B", 0)).status).toBe("UNTRACKED");
    fake.store(w.f.b).items.get(w.keys[0].item.B)!.tracked = true;
    fake.sell(w.f.b, w.keys[0].item.B, w.location.B, 3, { lose: true });
    fake.track(w.f.b, w.keys[0].item.B, true);
    await w.run(2 * MINUTE);
    expect([w.available("A", 0), w.available("B", 0)]).toEqual([37, 37]);
  });

  it("A untracked, B sells 30, A back at 100: 70/70; and mirrored", async () => {
    for (const [off, on] of [
      ["A", "B"],
      ["B", "A"],
    ] as const) {
      const w = await world(clock);
      await w.addKey(100);
      fake.track(w.shop(off), w.keys[0].item[off], false);
      await w.run(MINUTE);
      w.sell(on, 30);
      await w.run(MINUTE);
      fake.track(w.shop(off), w.keys[0].item[off], true);
      expect(await settled(w)).toEqual([70, 70]);
    }
  });

  it("tracking back on A, a sale before the app looks: 68/68", async () => {
    const w = await world(clock);
    await w.addKey(70);
    fake.track(w.f.a, w.keys[0].item.A, false);
    await w.run(MINUTE);
    fake.store(w.f.a).items.get(w.keys[0].item.A)!.tracked = true;
    fake.sell(w.f.a, w.keys[0].item.A, w.location.A, 2, { lose: true });
    fake.track(w.f.a, w.keys[0].item.A, true);
    expect(await settled(w)).toEqual([68, 68]);
  });

  it("tracking off on both, A back typed 50: 50/50 and one STOCK_BOTH_INVALID row with both numbers", async () => {
    const w = await world(clock);
    await w.addKey(100);
    fake.track(w.f.a, w.keys[0].item.A, false);
    fake.track(w.f.b, w.keys[0].item.B, false);
    await w.run(MINUTE);
    fake.store(w.f.a).items.get(w.keys[0].item.A)!.tracked = true;
    fake.type(w.f.a, w.keys[0].item.A, w.location.A, 50, { lose: true });
    fake.track(w.f.a, w.keys[0].item.A, true);
    await w.run(MINUTE);
    fake.track(w.f.b, w.keys[0].item.B, true);
    expect(await settled(w)).toEqual([50, 50]);
    const rows = await w.conflicts("STOCK_BOTH_INVALID");
    expect(rows).toHaveLength(1);
    expect(rows[0].details).toMatchObject({ A: 50, B: 100 });
  });

  it("a stock stop: These are real counts the edits; Put them back with an order counted, no new stop at once", async () => {
    // The pair stop's floor of 200 keys is a stored limit; 20 keeps this world small.
    const limits = { largeAbs: 1000, pairStopFloor: 20 };
    const real = await world(clock, { limits });
    for (let i = 0; i < 25; i++) await real.addKey(50);
    for (let i = 0; i < 25; i++) real.type("A", 49, i);
    await real.run(MINUTE);
    let automation = await prisma.pairAutomation.findUniqueOrThrow({
      where: { id: real.f.automation!.id },
    });
    expect(automation).toMatchObject({
      stockStop: "MANY_SMALL_EDITS",
      stockStopSide: "A",
    });
    expect(real.writes()).toBe(0);
    await clearStockStop(ownerOf(real), { choice: "REAL" });
    await real.run(2 * MINUTE);
    for (let i = 0; i < 25; i++)
      expect([real.available("A", i), real.available("B", i)]).toEqual([
        49, 49,
      ]);

    const back = await world(clock, { limits });
    for (let i = 0; i < 25; i++) await back.addKey(50);
    for (let i = 0; i < 25; i++) back.type("A", 49, i);
    await back.run(MINUTE);
    // Keys read before the stop fired were counted; the others wait unread.
    const counted = new Set(
      (
        await prisma.stockEvent.findMany({
          where: { workspaceId: back.f.workspaceId, kind: "OBSERVED_EDIT" },
        })
      ).map((event) => event.stockKeyId),
    );
    expect(counted.size).toBe(20);
    const last = back.keys.length - 1;
    expect(counted.has(back.keys[last].id)).toBe(false);
    back.sell("A", 2, last);
    await clearStockStop(ownerOf(back), { choice: "PUT_BACK" });
    await back.run(2 * MINUTE);
    automation = await prisma.pairAutomation.findUniqueOrThrow({
      where: { id: back.f.automation!.id },
    });
    expect(automation.stockStop).toBeNull();
    expect([back.available("A", last), back.available("B", last)]).toEqual([
      48, 48,
    ]);
    for (let i = 0; i < last; i++)
      expect([back.available("A", i), back.available("B", i)]).toEqual(
        counted.has(back.keys[i].id) ? [49, 49] : [50, 50],
      );
  });

  it("a stock stop on B; Put them back pressed while paused; Resume 30 minutes later: B's edits are put back, its orders count, nothing reaches A", async () => {
    const w = await world(clock, {
      limits: { largeAbs: 1000, pairStopFloor: 20 },
    });
    for (let i = 0; i < 25; i++) await w.addKey(50);
    for (let i = 0; i < 25; i++) w.type("B", 49, i);
    await w.run(MINUTE);
    expect(
      (
        await prisma.pairAutomation.findUniqueOrThrow({
          where: { id: w.f.automation!.id },
        })
      ).stockStopSide,
    ).toBe("B");
    const counted = new Set(
      (
        await prisma.stockEvent.findMany({
          where: { workspaceId: w.f.workspaceId, kind: "OBSERVED_EDIT" },
        })
      ).map((e) => e.stockKeyId),
    );
    const { pausePair, resumePair } =
      await import("../../../app/services/pair-controls.server");
    await pausePair(ownerOf(w));
    await clearStockStop(ownerOf(w), { choice: "PUT_BACK" });
    const last = w.keys.length - 1;
    w.sell("B", 2, last);
    await clock.advance(30 * MINUTE);
    await resumePair(ownerOf(w));
    await w.run(3 * MINUTE);
    expect([w.available("A", last), w.available("B", last)]).toEqual([48, 48]);
    for (let i = 0; i < last; i++)
      if (!counted.has(w.keys[i].id))
        expect([w.available("A", i), w.available("B", i)]).toEqual([50, 50]);
  });

  it("B down 3 hours while A sells 15 and B sells 7: 78/78/78", async () => {
    const w = await world(clock);
    await w.addKey(100);
    fake.store(w.f.b).down = true;
    w.sell("A", 15);
    fake.sell(w.f.b, w.keys[0].item.B, w.location.B, 7, { lose: true });
    w.truth[0] -= 7;
    await w.run(3 * HOUR, { idleStepMs: 10 * MINUTE });
    // One failing call per backoff interval, however long the outage.
    expect(
      fake.calls.filter((c) => c.shop === w.f.b && c.outcome === "DOWN").length,
    ).toBeLessThan(80);
    fake.store(w.f.b).down = false;
    expect(await settled(w, 10 * MINUTE)).toEqual([78, 78]);
    expect((await w.key()).agreed).toBe(78);
  });

  it("8 hours with every webhook lost: A sells 8 and B 5, correct within one sweep cycle", async () => {
    const w = await world(clock);
    await w.addKey(100);
    await w.run(MINUTE);
    fake.sell(w.f.a, w.keys[0].item.A, w.location.A, 8, { lose: true });
    fake.sell(w.f.b, w.keys[0].item.B, w.location.B, 5, { lose: true });
    w.truth[0] -= 13;
    expect(await settled(w, 35 * MINUTE)).toEqual([87, 87]);
  });

  it("a write landed with its response lost, a request lost, a response lost twice, throttled: one application each", async () => {
    for (const faults of [
      ["LOSE_RESPONSE"],
      ["LOSE_REQUEST"],
      ["LOSE_RESPONSE", "LOSE_RESPONSE"],
      ["THROTTLE"],
    ] as const) {
      const w = await world(clock);
      await w.addKey(100);
      fake.applyFaults = faults.map((fault) => ({ shop: w.f.b, fault }));
      w.sell("A", 10);
      expect(await settled(w)).toEqual([90, 90]);
      expect([...fake.applied.values()].reduce((a, b) => a + b, 0)).toBe(1);
      expect(await w.invariants()).toEqual([]);
      fake.reset();
    }
  });

  it("stale, duplicate and day-late deliveries cost at most one no-op read each", async () => {
    const w = await world(clock);
    await w.addKey(100);
    w.sell("A", 1, 0, { duplicate: true });
    expect(await settled(w)).toEqual([99, 99]);
    const reads = fake.calls.filter(
      (c) => c.operation === "SyncPilotStockRead",
    ).length;
    fake.deliver(w.f.a, w.keys[0].item.A, w.location.A, { delayMs: 0 });
    await w.run(MINUTE, { idleStepMs: 5 * SECOND });
    expect(w.writes()).toBe(1);
    expect(
      fake.calls.filter((c) => c.operation === "SyncPilotStockRead").length -
        reads,
    ).toBeLessThanOrEqual(3);
  });

  it("reads lagging 2, 20 and 90 s: final correct, no hold", async () => {
    for (const lag of [2 * SECOND, 20 * SECOND, 90 * SECOND]) {
      const w = await world(clock);
      await w.addKey(100);
      fake.store(w.f.a).readLagMs = lag;
      fake.store(w.f.b).readLagMs = lag;
      w.sell("A", 5);
      expect(await settled(w, 10 * MINUTE)).toEqual([95, 95]);
      expect(await w.conflicts("STOCK_HELD")).toHaveLength(0);
      fake.reset();
    }
  });

  it("a read lagging 90 s behind the app's own write is not counted as an edit: one write, 95/95", async () => {
    const w = await world(clock);
    await w.addKey(100);
    fake.store(w.f.a).readLagMs = 90 * SECOND;
    fake.store(w.f.b).readLagMs = 90 * SECOND;
    w.sell("A", 5);
    // B's reads show its 100 from before the write for 90 s, longer than the three
    // stale tries and the second look. Counted, that 100 undid the write and the
    // stores swapped writes until the run ended, at [90,100], [110,90] or [105,95].
    expect(await settled(w, 10 * MINUTE)).toEqual([95, 95]);
    expect(w.writes()).toBe(1);
    expect(await w.events("OBSERVED_EDIT")).toHaveLength(0);
    expect(await w.invariants()).toEqual([]);
  });
});
