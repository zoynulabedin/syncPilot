import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import {
  passHooks,
  passSabotage,
} from "../../../app/services/product-pass.server";
import { useSimulatedClock } from "../simulated-clock";
import type { Pair } from "../two-way-fixtures";
import { fake, type FakeProduct } from "./fake-products";
import {
  advance,
  overwrites,
  productPair,
  settle,
  switches,
  twins,
} from "./harness";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-products");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
  };
});

/**
 * Random worlds, the product field profiles (section 13): seeded, 10 worlds a profile
 * here, 200 with TEST_FULL=1 and 1,000 with TEST_FULL=2. Each world edits fields and
 * tags in both stores in rounds with no sync between edits, then lets the stores settle,
 * and checks the invariants: i6 the pair converges; i7 a field changed on one side only
 * ends with that side's value; 7log a field both sides changed to different values is
 * logged as an overwrite; i10 a settled pair writes nothing more.
 */
const WORLDS =
  process.env.TEST_FULL === "2" ? 1000 : process.env.TEST_FULL === "1" ? 200 : 10;
const FIELDS = ["title", "vendor", "productType", "descriptionHtml"] as const;
type Field = (typeof FIELDS)[number];
type Profile = {
  name: string;
  /** Chance an edit sends no delivery, found only by the changed sweep. */
  lost?: number;
  /** Chance each write meets a lost request or a lost response. */
  faults?: number;
  normalising?: boolean;
  bothSides?: boolean;
};
const PROFILES: Profile[] = [
  { name: "clean" },
  { name: "bothEdits", bothSides: true },
  { name: "lostDeliveries", lost: 0.4, bothSides: true },
  { name: "lostResponses", faults: 0.3, bothSides: true },
  { name: "normalising", normalising: true, bothSides: true },
];

/** A small seeded generator (mulberry32), so a failing world can be replayed. */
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
const shape = (profile: Profile, field: Field, value: string) =>
  profile.normalising && field === "descriptionHtml" ? value.trim() : value;

type Link = Awaited<ReturnType<typeof twins>>;
export type Breach = { invariant: string; detail: string };

/** i6: the two products hold the same values, in their own forms. */
export function converged(
  f: Pair,
  { a, b }: { a: FakeProduct; b: FakeProduct },
  profile: Profile = { name: "" },
): Breach[] {
  const pa = fake.get(f.a, a.id)!,
    pb = fake.get(f.b, b.id)!;
  const breaches: Breach[] = [];
  for (const field of FIELDS)
    if (shape(profile, field, pa[field]) !== shape(profile, field, pb[field]))
      breaches.push({
        invariant: "i6",
        detail: `${field}: ${pa[field]} / ${pb[field]}`,
      });
  if (JSON.stringify([...pa.tags].sort()) !== JSON.stringify([...pb.tags].sort()))
    breaches.push({ invariant: "i6", detail: `tags ${pa.tags} / ${pb.tags}` });
  return breaches;
}

async function world(seed: number, profile: Profile) {
  const next = random(seed);
  const f = await productPair({ sweeps: !!profile.lost });
  // No world is about the guard: its limits are lifted.
  await prisma.pairAutomation.update({
    where: { id: f.automation!.id },
    data: {
      limits: {
        guard: { CHANGED_FIELDS: 1e6, STATUS_AWAY: 1e6, AUTO_OVERWRITES: 1e6 },
      },
    },
  });
  if (profile.normalising) fake.normalising.add(f.b);
  const links: Link[] = [await twins(f), await twins(f)];
  const breaches: Breach[] = [];
  let counter = 0;
  for (let round = 0; round < 3; round++) {
    const typed = links.map(() => ({
      A: {} as Partial<Record<Field, string>>,
      B: {} as Partial<Record<Field, string>>,
      tags: { A: new Set<string>(), B: new Set<string>() },
    }));
    for (let edit = 0; edit < 4; edit++) {
      const i = Math.floor(next() * links.length);
      const side = profile.bothSides && next() < 0.5 ? "B" : "A";
      const shop = side === "A" ? f.a : f.b;
      const product = side === "A" ? links[i].a : links[i].b;
      const deliver = !(profile.lost && next() < profile.lost);
      if (next() < 0.25) {
        const tag = `t${++counter}`;
        typed[i].tags[side].add(tag);
        await fake.edit(
          shop,
          product.id,
          { tags: [...fake.get(shop, product.id)!.tags, tag] },
          deliver,
        );
      } else {
        const field = FIELDS[Math.floor(next() * FIELDS.length)];
        const value =
          field === "descriptionHtml"
            ? ` <p>${side}${++counter}</p> `
            : `${side}${++counter}`;
        typed[i][side][field] = value;
        await fake.edit(shop, product.id, { [field]: value }, deliver);
      }
    }
    if (profile.faults)
      for (const operation of [
        "SyncPilotProductFields",
        "SyncPilotTagsAdd",
        "SyncPilotTagsRemove",
      ])
        for (let n = 0; n < 4; n++)
          if (next() < profile.faults)
            fake.fault(
              operation,
              next() < 0.5 ? "lostRequest" : "lostResponse",
            );
    const logged = new Map(
      await Promise.all(
        links.map(
          async ({ link }) => [link.id, (await overwrites(link.id)).length] as const,
        ),
      ),
    );
    if (profile.lost) await advance(clock, 16 * 60_000);
    await settle(clock, 80);
    fake.faults.clear();
    for (const [i, current] of links.entries()) {
      breaches.push(...converged(f, current, profile));
      const pa = fake.get(f.a, current.a.id)!;
      const newRows =
        (await overwrites(current.link.id)).length - logged.get(current.link.id)!;
      let conflicts = 0;
      for (const field of FIELDS) {
        const a = typed[i].A[field],
          b = typed[i].B[field];
        if (a !== undefined && b === undefined && shape(profile, field, pa[field]) !== shape(profile, field, a))
          breaches.push({ invariant: "i7", detail: `${field} lost A's ${a}` });
        if (b !== undefined && a === undefined && shape(profile, field, pa[field]) !== shape(profile, field, b))
          breaches.push({ invariant: "i7", detail: `${field} lost B's ${b}` });
        if (a !== undefined && b !== undefined) {
          conflicts++;
          if (![a, b].map((v) => shape(profile, field, v)).includes(shape(profile, field, pa[field])))
            breaches.push({ invariant: "i7", detail: `${field} is neither edit` });
        }
      }
      for (const side of ["A", "B"] as const)
        for (const tag of typed[i].tags[side])
          if (!pa.tags.includes(tag))
            breaches.push({ invariant: "i7", detail: `tag ${tag} lost` });
      if (newRows < conflicts)
        breaches.push({
          invariant: "7log",
          detail: `${conflicts} fields both changed, ${newRows} logged`,
        });
    }
  }
  // i10: a settled pair writes nothing more, even after a sweep of both stores.
  const writes = fake.mutations().length;
  await prisma.pairAutomation.update({
    where: { id: f.automation!.id },
    data: { sweepState: {} },
  });
  await settle(clock, 80);
  if (fake.mutations().length !== writes)
    breaches.push({ invariant: "i10", detail: "writes after settling" });
  return breaches;
}

let clock: ReturnType<typeof useSimulatedClock>;

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "random worlds, product field profiles",
  () => {
    clock = useSimulatedClock();
    beforeEach(() => {
      fake.reset();
      switches();
    });
    afterEach(async () => {
      for (const key of Object.keys(passSabotage) as (keyof typeof passSabotage)[])
        passSabotage[key] = false;
      passHooks.effect = undefined;
      vi.unstubAllEnvs();
      await clock.reset();
    });
    afterAll(() => prisma.$disconnect());

    for (const profile of PROFILES)
      it(
        `${profile.name}: ${WORLDS} worlds hold i6, i7, 7log and i10`,
        async () => {
          for (let seed = 1; seed <= WORLDS; seed++) {
            fake.reset();
            await clock.reset();
            const breaches = await world(seed * 7919, profile);
            expect([profile.name, seed, breaches]).toEqual([
              profile.name,
              seed,
              [],
            ]);
            expect(fake.crossed()).toEqual([]);
          }
        },
        600_000,
      );

    describe("sabotage must fail", () => {
      /** Both changed the title; A's newer edit overwrites B's, and the response is lost. */
      async function lostOverwrite() {
        const f = await productPair();
        const pair = await twins(f);
        await fake.edit(f.b, pair.b.id, { title: "B's edit" }, false);
        await fake.edit(f.a, pair.a.id, { title: "A's newer edit" });
        fake.fault("SyncPilotProductFields", "lostResponse");
        await settle(clock);
        const breaches = converged(f, pair);
        if (!(await overwrites(pair.link.id)).length)
          breaches.push({ invariant: "7log", detail: "overwrite not logged" });
        return breaches;
      }
      /** A person types in B just after the app's write lands there. */
      async function typedAfterWrite() {
        const f = await productPair();
        const pair = await twins(f);
        passHooks.effect = async (point) => {
          if (point !== "mutation-returned") return;
          passHooks.effect = undefined;
          await fake.edit(f.b, pair.b.id, { title: "Typed in B" });
        };
        await fake.edit(f.a, pair.a.id, { title: "From A" });
        await settle(clock);
        return converged(f, pair);
      }

      it("the checks pass on the real code", async () => {
        expect(await lostOverwrite()).toEqual([]);
        expect(await typedAfterWrite()).toEqual([]);
      });
      it("send before intent", async () => {
        passSabotage.sendBeforeIntent = true;
        expect(await lostOverwrite()).not.toEqual([]);
      });
      it("overwrite log after the write", async () => {
        passSabotage.overwriteLogAfterWrite = true;
        expect(await lostOverwrite()).not.toEqual([]);
      });
      it("base from a read-back", async () => {
        passSabotage.baseFromReadBack = true;
        expect(await typedAfterWrite()).not.toEqual([]);
      });
    });
  },
);
