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
  runStockOnce,
  stockTestHooks,
} from "../../../app/services/stock-lane.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-shopify";
import {
  MINUTE,
  SECOND,
  allOn,
  world,
  type World,
  retireWorlds,
} from "./harness";

vi.mock(
  "../../../app/services/shopify-client.server",
  async () => (await import("./fake-shopify")).shopifyClientMock,
);

/**
 * Sabotage must fail (section 13): each safety rule of the stock lane, turned off
 * behind a test-only flag, must make the invariants break on a world built to need
 * it, and the same world must pass with the rule on. So the suites can be trusted to
 * notice when the rule is lost.
 */
type Case = {
  flag: string;
  world: (w: World) => Promise<void>;
};
const cases: Case[] = [
  {
    // Counted before Shopify confirmed: a refused write leaves seen wrong.
    flag: "CREDIT_BEFORE_CONFIRM",
    world: async (w) => {
      await w.addKey(100);
      w.sell("A", 10);
      let once = true;
      stockTestHooks.crash = (point) => {
        if (once && point === "write:before-send") {
          once = false;
          w.sell("B", 1, 0, { lose: true });
        }
      };
      await w.run(3 * MINUTE);
    },
  },
  {
    // A new key per send: a lost response, then a resend that applies again.
    flag: "NEW_KEY_PER_SEND",
    world: async (w) => {
      await w.addKey(100);
      fake.applyFaults = [{ shop: w.f.b, fault: "LOSE_RESPONSE" }];
      w.sell("A", 10);
      await w.run(3 * MINUTE);
    },
  },
  {
    // A key from the numbers: the same change twice in a day is answered from the first.
    flag: "KEY_FROM_NUMBERS",
    world: async (w) => {
      await w.addKey(100);
      w.sell("A", 10);
      await w.run(MINUTE);
      w.type("A", 100);
      await w.run(MINUTE);
      w.sell("A", 10);
      await w.run(2 * MINUTE);
    },
  },
  {
    // Reading while a write is open counts the app's own landed write as a change.
    flag: "READ_WHILE_OPEN",
    world: async (w) => {
      await w.addKey(100);
      fake.applyFaults = [{ shop: w.f.b, fault: "LOSE_RESPONSE" }];
      w.sell("A", 10);
      await w.run(3 * MINUTE);
    },
  },
  {
    // No lease and epoch check: a stalled worker's old read lands after another's, and
    // the app writes a store away from the truth until the next read heals it (i3b).
    flag: "NO_FENCE",
    world: async (w) => {
      await w.addKey(100);
      fake.onApplied = (shop, item, location) => {
        const level = fake.level(shop, item, location)!;
        if (level.available !== w.truth[0])
          w.extra.push(
            `i3b a write set ${level.available} while the truth was ${w.truth[0]}`,
          );
      };
      w.sell("A", 10);
      let once = true;
      stockTestHooks.crash = async (point, worker) => {
        if (!once || point !== "pass:read" || worker !== w.worker) return;
        once = false;
        // This worker stalls past its lease; another one runs, and A is restocked.
        await w.clock.advance(121 * SECOND);
        stockTestHooks.crash = null;
        for (let n = 0; n < 6; n++) await runStockOnce("other-worker", w.scope);
        w.type("A", 100);
        await w.run(MINUTE, { worker: "other-worker" });
        stockTestHooks.crash = () => undefined;
      };
      await w.run(30 * SECOND, { idleStepMs: SECOND });
      stockTestHooks.crash = null;
      await w.run(2 * MINUTE, { worker: "other-worker" });
    },
  },
  {
    // Delivered numbers as data: a late, reordered delivery is believed.
    flag: "DELIVERED_AS_DATA",
    world: async (w) => {
      await w.addKey(100);
      w.sell("A", 1, 0, { delayMs: 8 * SECOND });
      w.sell("A", 1, 0, { delayMs: 300 });
      await w.run(3 * MINUTE);
    },
  },
  {
    // No sweep: with every webhook lost, nothing ever notices.
    flag: "NO_SWEEP",
    world: async (w) => {
      await w.addKey(100);
      await w.run(MINUTE);
      w.sell("A", 8, 0, { lose: true });
      w.sell("B", 5, 0, { lose: true });
      await w.run(40 * MINUTE);
    },
  },
];

describe.skipIf(!process.env.TEST_DATABASE_URL)("stock sabotage", () => {
  vi.setConfig({ testTimeout: 300_000 });
  const clock = useSimulatedClock();
  let restore: () => void;
  beforeEach(() => {
    fake.reset();
    restore = allOn();
  });
  afterEach(() => {
    stockTestHooks.crash = null;
    stockTestHooks.sabotage.clear();
    restore();
  });
  afterAll(async () => {
    await retireWorlds();
    await prisma.$disconnect();
  });

  async function play(item: Case, sabotage: boolean) {
    fake.reset();
    stockTestHooks.sabotage.clear();
    stockTestHooks.crash = null;
    if (sabotage) {
      if (item.flag === "DELIVERED_AS_DATA")
        fake.assumptions.deliveredAsData = true;
      else stockTestHooks.sabotage.add(item.flag);
    }
    const w = await world(clock);
    await item.world(w);
    stockTestHooks.crash = null;
    stockTestHooks.sabotage.clear();
    fake.assumptions.deliveredAsData = false;
    return w.invariants();
  }

  for (const item of cases)
    it(`${item.flag} turns the suite red, and the same world passes without it`, async () => {
      expect(await play(item, false)).toEqual([]);
      expect((await play(item, true)).length).toBeGreaterThan(0);
    });
});
