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
import { fake } from "./fake-shopify";
import {
  MINUTE,
  SECOND,
  allOn,
  world,
  type Letter,
  type World,
  retireWorlds,
} from "./harness";

vi.mock(
  "../../../app/services/shopify-client.server",
  async () => (await import("./fake-shopify")).shopifyClientMock,
);

/**
 * Random worlds (section 13): seeded, 10 per stock profile in the integration run, 200
 * behind TEST_FULL=1. Each world runs random sales and edits in both stores for a few
 * minutes under its profile's faults, then stays quiet; the invariants are i1 to i5.
 * The first-copy profile runs with package 4.
 */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Crash extends Error {}

type Profile = {
  name: string;
  setup?: (w: World, rand: () => number) => void;
  delivery?: (rand: () => number) => {
    lose?: boolean;
    duplicate?: boolean;
    delayMs?: number;
  };
  edits?: boolean;
  crashes?: number;
  outage?: boolean;
};
const profiles: Profile[] = [
  { name: "clean" },
  {
    name: "lost, duplicate and late deliveries",
    delivery: (rand) => ({
      lose: rand() < 0.3,
      duplicate: rand() < 0.2,
      delayMs: Math.floor(rand() * 20_000),
    }),
  },
  { name: "hand edits in both stores", edits: true },
  {
    name: "read lag",
    setup: (w, rand) => {
      const lag = [2_000, 20_000][Math.floor(rand() * 2)];
      fake.store(w.f.a).readLagMs = lag;
      fake.store(w.f.b).readLagMs = lag;
    },
  },
  { name: "an outage of store B", outage: true },
  { name: "crashing workers", crashes: 0.03 },
];

describe.skipIf(!process.env.TEST_DATABASE_URL)("random stock worlds", () => {
  vi.setConfig({ testTimeout: 1_800_000 });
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

  const worlds = process.env.TEST_FULL === "1" ? 200 : 10;

  async function play(profile: Profile, seed: number) {
    fake.reset();
    const rand = random(seed);
    const w = await world(clock);
    const keys = 1 + Math.floor(rand() * 2);
    for (let k = 0; k < keys; k++) await w.addKey(30 + Math.floor(rand() * 20));
    profile.setup?.(w, rand);
    if (profile.crashes) {
      const chance = profile.crashes;
      stockTestHooks.crash = () => {
        if (rand() < chance) throw new Crash();
      };
    }
    let worker = w.worker,
      restarts = 0;
    const events = 6 + Math.floor(rand() * 6);
    for (let e = 0; e < events; e++) {
      const letter: Letter = rand() < 0.5 ? "A" : "B";
      const index = Math.floor(rand() * keys);
      const delivery = profile.delivery?.(rand) ?? {};
      if (profile.edits && rand() < 0.4) {
        const now = w.available(letter, index);
        w.type(
          letter,
          Math.max(0, now + Math.floor(rand() * 9) - 4),
          index,
          delivery,
        );
      } else w.sell(letter, 1 + Math.floor(rand() * 3), index, delivery);
      if (profile.outage && e === 2) fake.store(w.f.b).down = true;
      if (profile.outage && e === events - 2) fake.store(w.f.b).down = false;
      try {
        await w.run(Math.floor(rand() * 15 * SECOND), {
          worker,
          idleStepMs: 5 * SECOND,
        });
      } catch (error) {
        if (!(error instanceof Crash)) throw error;
        await clock.advance(121 * SECOND);
        worker = `${w.worker}-${++restarts}`;
      }
    }
    fake.store(w.f.b).down = false;
    stockTestHooks.crash = null;
    await w.run(5 * MINUTE, { worker: `${w.worker}-settle` });
    // i3: nothing is written in a quiet period once the stores agree.
    const before = w.writes();
    await w.run(30 * MINUTE, {
      worker: `${w.worker}-quiet`,
      idleStepMs: 5 * MINUTE,
    });
    const broken = await w.invariants();
    if (w.writes() !== before)
      broken.push(`i3 ${w.writes() - before} writes while quiet`);
    // i4: an app write below zero only where real sales took the truth there.
    if (fake.belowZero.length && w.truth.every((t) => t >= 0))
      broken.push(`i4 below zero: ${JSON.stringify(fake.belowZero)}`);
    const held = await prisma.stockKeySide.count({
      where: {
        stockKey: { storePairId: w.f.pair.id },
        status: { startsWith: "HELD" },
      },
    });
    return { broken, held };
  }

  for (const [index, profile] of profiles.entries())
    it(`${profile.name}: ${worlds} worlds end equal, at the truth, with each write applied once`, async () => {
      const failures: string[] = [];
      for (let n = 0; n < worlds; n++) {
        const seed = 1000 * (index + 1) + n;
        const { broken, held } = await play(profile, seed);
        // A world held for a person is not a breach; none of these profiles should hold.
        if (held) failures.push(`seed ${seed}: ${held} sides held`);
        for (const line of broken) failures.push(`seed ${seed}: ${line}`);
      }
      expect(failures).toEqual([]);
    });
});
