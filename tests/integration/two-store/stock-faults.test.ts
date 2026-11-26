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
import {
  pauseAllForRestore,
  pausePair,
  resumePair,
} from "../../../app/services/pair-controls.server";
import {
  answerStockWrite,
  retryStock,
  setBothStock,
} from "../../../app/services/stock-actions.server";
import {
  recoverAllPairs,
  stockTestHooks,
} from "../../../app/services/stock-lane.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-shopify";
import {
  HOUR,
  MINUTE,
  SECOND,
  allOn,
  ownerOf,
  world,
  retireWorlds,
} from "./harness";

vi.mock(
  "../../../app/services/shopify-client.server",
  async () => (await import("./fake-shopify")).shopifyClientMock,
);

/** The named stock scenarios about faults, outages, refusals and known limits (section 13). */
describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "stock faults and known limits",
  () => {
    vi.setConfig({ testTimeout: 300_000 });
    const clock = useSimulatedClock();
    let restore: () => void;
    beforeEach(() => {
      fake.reset();
      restore = allOn();
    });
    afterEach(() => {
      stockTestHooks.crash = null;
      restore();
    });
    afterAll(async () => {
      await retireWorlds();
      await prisma.$disconnect();
    });

    it("an item gone from a store is never read as zero, and its product is marked dirty for the product layer", async () => {
      const w = await world(clock);
      const key = await w.addKey(100);
      fake.store(w.f.b).items.delete(key.item.B);
      fake.deliver(w.f.b, key.item.B, w.location.B);
      await w.run(MINUTE);
      expect((await w.sideRow("B")).status).toBe("GONE");
      expect(w.available("A")).toBe(100);
      expect(w.writes()).toBe(0);
      expect(
        await prisma.dirtyResource.findUnique({
          where: {
            shopDomain_kind_gid: {
              shopDomain: w.f.b,
              kind: "PRODUCT",
              gid: key.product.B,
            },
          },
        }),
      ).toMatchObject({ productMappingId: key.linkId, source: "STOCK_GONE" });
    });

    it("both typed 97 from 100 ends 94/94 (known limit)", async () => {
      const w = await world(clock);
      await w.addKey(100);
      w.type("A", 97);
      w.type("B", 97);
      await w.run(3 * MINUTE);
      expect([w.available("A"), w.available("B")]).toEqual([94, 94]);
    });

    it("an ERP restating 100 after B sold 5 ends 100/100 (known limit)", async () => {
      const w = await world(clock);
      await w.addKey(100);
      w.sell("B", 5);
      await w.run(MINUTE);
      w.type("A", 100);
      await w.run(MINUTE);
      expect([w.available("A"), w.available("B")]).toEqual([100, 100]);
    });

    it("both typed 50 from 100, 2 s apart: held on both sides", async () => {
      const w = await world(clock);
      await w.addKey(100);
      w.type("A", 50);
      await w.run(2 * SECOND, { idleStepMs: 500 });
      w.type("B", 50);
      await w.run(3 * MINUTE);
      expect((await w.key()).sides.map((s) => s.status)).toEqual([
        "HELD_LARGE",
        "HELD_LARGE",
      ]);
      expect([w.available("A"), w.available("B")]).toEqual([50, 50]);
    });

    it("A typed 50 and accepted; a minute later the same correction lands in B as -50: B held, not counted twice", async () => {
      const w = await world(clock);
      await w.addKey(100);
      w.type("A", 50);
      await w.run(2 * MINUTE);
      expect([w.available("A"), w.available("B")]).toEqual([50, 50]);
      w.type("B", 0);
      await w.run(3 * MINUTE);
      expect((await w.sideRow("B")).status).toBe("HELD_LARGE");
      expect(w.available("A")).toBe(50);
      expect((await w.key()).agreed).toBe(50);
    });

    it("a second sync tool mirroring every write back is held RUNAWAY at 38", async () => {
      const w = await world(clock);
      await w.addKey(100);
      // The tool copies each change the app makes in B onto A, as an edit.
      fake.onApplied = (shop, _item, _location, delta) => {
        if (shop !== w.f.b) return;
        queueMicrotask(() =>
          fake.type(
            w.f.a,
            w.keys[0].item.A,
            w.location.A,
            w.available("A") + delta,
          ),
        );
      };
      w.sell("A", 1);
      await w.run(20 * MINUTE);
      expect((await w.sideRow("A")).status).toBe("HELD_RUNAWAY");
      expect(w.available("A")).toBe(38);
    });

    it("equalised by hand during a pause: A sold 10, a person types 90 into B: 80/80 (known limit)", async () => {
      const w = await world(clock);
      await w.addKey(100);
      await pausePair(ownerOf(w));
      w.sell("A", 10);
      w.type("B", 90);
      await w.run(2 * MINUTE);
      expect(w.writes()).toBe(0);
      await resumePair(ownerOf(w));
      await w.run(3 * MINUTE);
      expect([w.available("A"), w.available("B")]).toEqual([80, 80]);
    });

    it("a quiet key whose tracking comes back at a stored 0 ends 100/100", async () => {
      const w = await world(clock);
      await w.addKey(100);
      fake.track(w.f.a, w.keys[0].item.A, false);
      await w.run(MINUTE);
      const level = w.level("A");
      level.available = 0;
      level.history.push({ at: fake.now(), available: 0, committed: 0 });
      fake.track(w.f.a, w.keys[0].item.A, true, w.location.A);
      await w.run(3 * MINUTE);
      expect([w.available("A"), w.available("B")]).toEqual([100, 100]);
    });

    it("a restore with no runbook ends 80/80 against a truth of 90 (known limit); the runbook step keeps 90", async () => {
      for (const runbook of [false, true]) {
        const w = await world(clock);
        await w.addKey(100);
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
            data: {
              seen: row.seen,
              seenCommitted: row.seenCommitted,
              signalSeq: { increment: 1 },
              lastSignal: "SWEEP",
            },
          });
        await prisma.stockKey.update({
          where: { id: before.id },
          data: { wakeAt: new Date(fake.now()) },
        });
        if (runbook) {
          await pauseAllForRestore();
          await expect(resumePair(ownerOf(w))).rejects.toThrow(
            "choose which store",
          );
          await resumePair(ownerOf(w), { stockNumbers: "A" });
        }
        await w.run(3 * MINUTE);
        expect([w.available("A"), w.available("B")]).toEqual(
          runbook ? [90, 90] : [80, 80],
        );
        fake.reset();
      }
    });

    it("60 of 200 zeroed in B: none copied, and an unrelated sale crosses", async () => {
      const w = await world(clock);
      for (let i = 0; i < 200; i++) await w.addKey(20 + (i % 5));
      for (let i = 0; i < 60; i++) w.type("B", 0, i);
      w.sell("A", 1, 150);
      await w.run(3 * MINUTE);
      for (let i = 0; i < 60; i++)
        expect(w.available("A", i)).toBe(20 + (i % 5));
      expect(w.available("B", 150)).toBe(20 + (150 % 5) - 1);
    });

    it("the app down 6 hours, every webhook lost: A 120, B 80, both written to 100 after recovery", async () => {
      const w = await world(clock);
      await w.addKey(100);
      fake.sell(w.f.a, w.keys[0].item.A, w.location.A, 30, { lose: true });
      fake.sell(w.f.b, w.keys[0].item.B, w.location.B, 20, { lose: true });
      fake.type(w.f.a, w.keys[0].item.A, w.location.A, 120, { lose: true });
      await clock.advance(6 * HOUR);
      await recoverAllPairs();
      await w.run(3 * MINUTE);
      expect([w.available("A"), w.available("B")]).toEqual([100, 100]);
    });

    it("stuck in progress for 6 hours: the key waits, A's sale still counts, STOCK_STUCK at 1 h, final exact", async () => {
      const w = await world(clock);
      await w.addKey(100);
      fake.applyFaults = [{ shop: w.f.b, fault: "STALL", stallMs: 6 * HOUR }];
      w.sell("A", 10);
      await w.run(30 * MINUTE, { idleStepMs: 5 * MINUTE });
      w.sell("A", 3);
      await w.run(MINUTE);
      expect((await w.key()).agreed).toBe(87);
      await w.run(40 * MINUTE, { idleStepMs: 5 * MINUTE });
      expect(await w.conflicts("STOCK_STUCK")).toHaveLength(1);
      expect(w.available("B")).toBe(100);
      await w.run(6 * HOUR, { idleStepMs: 10 * MINUTE });
      expect([w.available("A"), w.available("B")]).toEqual([87, 87]);
      expect(await w.invariants()).toEqual([]);
    });

    it("a 40 hour outage with a write in flight: untouched is not applied, v = to is applied, neither holds for a person", async () => {
      for (const [fault, later, outcome] of [
        ["LOSE_REQUEST", null, "ASSUMED_NOT_APPLIED"],
        ["LOSE_RESPONSE", null, "ASSUMED_APPLIED"],
        ["LOSE_RESPONSE", 1, "AMBIGUOUS"],
      ] as const) {
        const w = await world(clock);
        await w.addKey(100);
        // B's level has not moved for a while before the write.
        await clock.advance(2 * MINUTE);
        await w.sync();
        fake.applyFaults = [{ shop: w.f.b, fault }];
        // B goes down right after the write leaves, so no resend reaches it.
        stockTestHooks.crash = (point) => {
          if (point === "write:after-send") fake.store(w.f.b).down = true;
        };
        w.sell("A", 10);
        await w.run(5 * SECOND, { idleStepMs: SECOND });
        stockTestHooks.crash = null;
        await w.run(2 * HOUR, { idleStepMs: 30 * MINUTE });
        if (later)
          fake.sell(w.f.b, w.keys[0].item.B, w.location.B, later, {
            lose: true,
          });
        await clock.advance(38 * HOUR);
        fake.store(w.f.b).down = false;
        await w.run(30 * MINUTE, { idleStepMs: 5 * MINUTE });
        const [op] = await w.ops();
        expect(op.status).toBe(outcome);
        if (outcome === "AMBIGUOUS") {
          expect((await w.sideRow("B")).status).toBe("BLOCKED_AMBIGUOUS");
          const [row] = await w.conflicts("STOCK_AMBIGUOUS");
          expect((row.details as { historyUrl: string }).historyUrl).toContain(
            "inventory_history",
          );
          // Set both on an ambiguous write closes it as not applied; the store's number is anchored.
          await setBothStock(ownerOf(w), { keyId: w.keys[0].id, quantity: 50 });
          await w.run(3 * MINUTE);
          expect((await w.ops())[0].status).toBe("ASSUMED_NOT_APPLIED");
          expect([w.available("A"), w.available("B")]).toEqual([50, 50]);
        } else expect([w.available("A"), w.available("B")]).toEqual([90, 90]);
        fake.reset();
      }
    });

    it("Set both on a stuck write leaves the op open, and B is written once it resolves", async () => {
      const w = await world(clock);
      await w.addKey(100);
      fake.applyFaults = [{ shop: w.f.b, fault: "STALL", stallMs: 2 * HOUR }];
      w.sell("A", 10);
      await w.run(70 * MINUTE, { idleStepMs: 5 * MINUTE });
      expect(await w.conflicts("STOCK_STUCK")).toHaveLength(1);
      await setBothStock(ownerOf(w), { keyId: w.keys[0].id, quantity: 50 });
      await w.run(10 * MINUTE, { idleStepMs: 5 * MINUTE });
      expect((await w.ops())[0].status).toBe("SENT");
      expect(w.available("B")).toBe(100);
      await w.run(2 * HOUR, { idleStepMs: 10 * MINUTE });
      expect((await w.ops())[0].status).toBe("APPLIED");
      expect([w.available("A"), w.available("B")]).toEqual([50, 50]);
    });

    it("Landed on a stuck write closes it as applied; Did not land waits while Shopify still runs it", async () => {
      const w = await world(clock);
      await w.addKey(100);
      fake.applyFaults = [{ shop: w.f.b, fault: "STALL", stallMs: 5 * HOUR }];
      w.sell("A", 10);
      await w.run(70 * MINUTE, { idleStepMs: 5 * MINUTE });
      await expect(
        answerStockWrite(ownerOf(w), {
          keyId: w.keys[0].id,
          side: "B",
          landed: false,
        }),
      ).rejects.toThrow("still reports");
      await answerStockWrite(ownerOf(w), {
        keyId: w.keys[0].id,
        side: "B",
        landed: true,
      });
      expect((await w.ops())[0].status).toBe("ASSUMED_APPLIED");
      expect((await w.sideRow("B")).seen).toBe(90);
    });

    it("every write to one level answers ADJUST_QUANTITIES_FAILED: resent at 2.5 and 5 min, one new op, then blocked with no further op", async () => {
      const w = await world(clock);
      await w.addKey(100);
      fake.failingLevels.add(`${w.keys[0].item.B}|${w.location.B}`);
      w.sell("A", 10);
      await w.run(30 * MINUTE, { idleStepMs: MINUTE });
      const ops = await w.ops();
      expect(ops).toHaveLength(2);
      expect(ops.map((op) => [op.status, op.failedAnswers])).toEqual([
        ["REFUSED", 3],
        ["REFUSED", 3],
      ]);
      const sends = fake.calls.filter(
        (c) => c.operation === "SyncPilotStockApply",
      );
      expect(sends).toHaveLength(6);
      expect(
        new Set(sends.slice(0, 3).map((c) => c.variables.idempotencyKey)).size,
      ).toBe(1);
      expect((await w.sideRow("B")).status).toBe(
        "BLOCKED_ADJUST_QUANTITIES_FAILED",
      );
      await w.run(30 * MINUTE, { idleStepMs: 5 * MINUTE });
      expect(await w.ops()).toHaveLength(2);
    });

    it("a BLOCKED side and Retry: the write lands once, and the same code blocks again", async () => {
      const w = await world(clock);
      await w.addKey(100);
      // A code outside the table blocks at once.
      const original = fake.request.bind(fake);
      let refuse = 1;
      fake.request = async (shop, document, variables, options) => {
        if (
          refuse &&
          document.includes("SyncPilotStockApply") &&
          shop === w.f.b
        ) {
          refuse--;
          return {
            inventoryAdjustQuantities: {
              inventoryAdjustmentGroup: null,
              userErrors: [
                {
                  code: "INVALID_QUANTITY_TOO_HIGH",
                  field: null,
                  message: "x",
                },
              ],
            },
          };
        }
        return original(shop, document, variables, options);
      };
      w.sell("A", 10);
      await w.run(MINUTE);
      expect((await w.sideRow("B")).status).toBe(
        "BLOCKED_INVALID_QUANTITY_TOO_HIGH",
      );
      expect(w.available("B")).toBe(100);
      await retryStock(ownerOf(w), { keyId: w.keys[0].id, side: "B" });
      await w.run(MINUTE);
      expect([w.available("A"), w.available("B")]).toEqual([90, 90]);
      expect(w.writes("B")).toBe(1);
      refuse = 1;
      w.sell("A", 1);
      await w.run(MINUTE);
      expect((await w.sideRow("B")).status).toBe(
        "BLOCKED_INVALID_QUANTITY_TOO_HIGH",
      );
      fake.request = original;
    });
  },
);
