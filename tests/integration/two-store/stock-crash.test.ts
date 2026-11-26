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
import { stockTestHooks } from "../../../app/services/stock-lane.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake, type ApplyFault } from "./fake-shopify";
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

class Crash extends Error {}

/**
 * Crash enumeration on real code (section 13): the worker is killed at each effect
 * boundary of the five stock scripts, under three write outcomes, then a fresh worker
 * takes over once the lease runs out. Every run must end with the stores equal, at
 * the truth, and every landed write applied once and recorded as applied. Pairs of
 * crashes run behind TEST_FULL=1.
 */
type Script = {
  name: string;
  setup: (w: World) => Promise<void>;
};
const scripts: Script[] = [
  {
    name: "a sale in A",
    setup: async (w) => {
      await w.addKey(100);
      w.sell("A", 10);
    },
  },
  {
    name: "a sale in each store",
    setup: async (w) => {
      await w.addKey(100);
      w.sell("A", 1);
      w.sell("B", 2);
    },
  },
  {
    name: "a large restock that waits",
    setup: async (w) => {
      await w.addKey(40);
      w.type("A", 500);
    },
  },
  {
    name: "a write refused by a sale in between",
    setup: async (w) => {
      await w.addKey(100);
      w.sell("A", 10);
      let once = true;
      const before = stockTestHooks.crash;
      stockTestHooks.crash = async (point, worker) => {
        if (once && point === "write:before-send") {
          once = false;
          w.sell("B", 1, 0, { lose: true });
        }
        await before?.(point, worker);
      };
    },
  },
  {
    name: "a seed that writes the copy store",
    setup: async (w) => {
      const key = await w.addKey({ A: 30, B: 0, agreed: 30 });
      await prisma.stockKey.update({
        where: { id: key.id },
        data: {
          state: "SEEDING",
          seedSide: "A",
          seedKnownOther: 0,
          agreed: null,
          wakeAt: new Date(fake.now()),
        },
      });
    },
  },
];
const outcomes: (ApplyFault | null)[] = [null, "LOSE_RESPONSE", "LOSE_REQUEST"];

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "stock crash enumeration",
  () => {
    vi.setConfig({ testTimeout: 900_000 });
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

    /** One run with crashes at these effect numbers; returns how many effects it saw. */
    async function attempt(
      script: Script,
      outcome: ApplyFault | null,
      crashAt: number[],
    ) {
      fake.reset();
      const w = await world(clock);
      let seen = 0;
      stockTestHooks.crash = async () => {
        seen++;
        if (crashAt.includes(seen)) throw new Crash(`crash at ${seen}`);
      };
      await script.setup(w);
      if (outcome) fake.applyFaults = [{ shop: w.f.b, fault: outcome }];
      let worker = w.worker;
      for (let restart = 0; restart <= crashAt.length; restart++) {
        try {
          await w.run(90 * SECOND, { worker });
          break;
        } catch (error) {
          if (!(error instanceof Crash)) throw error;
          // The lease runs out; another worker takes over.
          await clock.advance(121 * SECOND);
          worker = `${w.worker}-restart-${restart}`;
        }
      }
      stockTestHooks.crash = null;
      await w.run(2 * MINUTE, { worker: `${w.worker}-final` });
      return { w, seen, broken: await w.invariants() };
    }

    for (const script of scripts)
      it(`survives a single crash at every effect of ${script.name}, under each write outcome`, async () => {
        const failures: string[] = [];
        for (const outcome of outcomes) {
          const clean = await attempt(script, outcome, []);
          expect(clean.broken).toEqual([]);
          const points = Math.min(clean.seen, 40);
          for (let at = 1; at <= points; at++) {
            const run = await attempt(script, outcome, [at]);
            if (run.broken.length)
              failures.push(
                `${outcome ?? "ok"} crash ${at}: ${run.broken.join("; ")}`,
              );
          }
          if (process.env.TEST_FULL === "1")
            for (let a = 1; a <= points; a++)
              for (let b = a + 1; b <= points; b++) {
                const run = await attempt(script, outcome, [a, b]);
                if (run.broken.length)
                  failures.push(
                    `${outcome ?? "ok"} crashes ${a},${b}: ${run.broken.join("; ")}`,
                  );
              }
        }
        expect(failures).toEqual([]);
      });
  },
);
