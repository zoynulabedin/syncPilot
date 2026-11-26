import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake, type CatProduct } from "./fake-catalog";
import {
  Driver,
  MINUTE,
  SECOND,
  copyOf,
  freshPair,
  linkOf,
  switchOn,
  switches,
  untilCopied,
} from "./harness";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-catalog");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
    budgetBelowHalf: () => false,
  };
});

/**
 * Random worlds, the first-copy profiles (section 13): seeded, 10 in the integration
 * run and 200 behind TEST_FULL=1. Each world copies a few products of random shape and
 * stock into an empty store while creates are lost and sales land, then sells in both
 * stores. Products carry up to three images, one of them sometimes shown by a variant
 * (package 6). The invariants: one copy per product, every link ACTIVE, both stores
 * showing the true number for every variant, every image copied once and its row ACTIVE
 * with equal stamps, and no image or variant written back to the origin.
 */
const WORLDS = process.env.TEST_FULL ? 200 : 10;
/** The writes no world's origin store may receive: variants and images (packages 5, 6). */
const WRITES = new Set([
  "SyncPilotVariantsUpdate",
  "SyncPilotVariantsCreate",
  "SyncPilotVariantsDelete",
  "SyncPilotStructureRewrite",
  "SyncPilotVariantMediaAttach",
  "SyncPilotVariantMediaDetach",
  "SyncPilotFileReferences",
  "SyncPilotFileDelete",
  "SyncPilotReorderMedia",
  "SyncPilotStagedUpload",
]);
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

describe.skipIf(!process.env.TEST_DATABASE_URL)("random worlds, first copy", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    expect(fake.crossed()).toEqual([]);
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  // WORLD=n runs one world alone.
  for (let world = 1; world <= WORLDS; world++)
    (process.env.WORLD && process.env.WORLD !== String(world) ? it.skip : it)(`world ${world}`, async () => {
      const next = random(world * 7919);
      const pick = (n: number) => Math.floor(next() * n);
      const f = await freshPair();
      const d = new Driver(f, clock);
      const products: CatProduct[] = [];
      const truth = new Map<string, number>();
      for (let p = 0, n = 2 + pick(3); p < n; p++) {
        const variants = Array.from({ length: 1 + pick(3) }, () => ({
          stock: pick(40),
        }));
        const product = fake.product(f.a, { variants, images: pick(4) });
        if (product.media.length && next() < 0.5)
          product.variants[0].mediaId = product.media[pick(product.media.length)].id;
        products.push(product);
        product.variants.forEach((v, i) => truth.set(v.item, variants[i].stock));
      }
      // Some creates are lost, request or response; the faults meet the first creates sent.
      for (let c = 0; c < products.length; c++) {
        const roll = next();
        if (roll < 0.25) fake.createFaults.push({ kind: "lostResponse" });
        else if (roll < 0.4) fake.createFaults.push({ kind: "lostRequest" });
      }
      await switchOn(d);
      const location = { A: fake.location(f.a), B: fake.location(f.b) };
      // Sales in A while the copy runs.
      const sell = (shop: string, item: string, at: string) => {
        const level = fake.level(shop, item, at);
        if (!level || level.available <= 0) return false;
        fake.sell(shop, item, at, 1);
        return true;
      };
      for (let round = 0; round < 6; round++) {
        await d.run((5 + pick(30)) * SECOND);
        const product = products[pick(products.length)];
        const variant = product.variants[pick(product.variants.length)];
        if (sell(f.a, variant.item, location.A))
          truth.set(variant.item, truth.get(variant.item)! - 1);
      }
      await untilCopied(d);
      // Sales in both stores once the copy has finished.
      for (let round = 0; round < 6; round++) {
        const product = products[pick(products.length)];
        const index = pick(product.variants.length);
        const copy = (await copyOf(f, product.id))!;
        const inA = next() < 0.5;
        const item = inA ? product.variants[index].item : copy.variants[index].item;
        if (sell(inA ? f.a : f.b, item, inA ? location.A : location.B))
          truth.set(product.variants[index].item, truth.get(product.variants[index].item)! - 1);
        await d.run((5 + pick(20)) * SECOND);
      }
      await d.run(10 * MINUTE);
      const broken: string[] = [];
      expect(fake.products(f.b)).toHaveLength(products.length);
      for (const product of products) {
        const link = await linkOf(f, product.id);
        if (link.state !== "ACTIVE") broken.push(`${product.id}: link ${link.state}`);
        const copy = await copyOf(f, product.id);
        if (!copy) {
          broken.push(`${product.id}: no copy`);
          continue;
        }
        product.variants.forEach((variant, index) => {
          const a = fake.level(f.a, variant.item, location.A)?.available;
          const b = fake.level(f.b, copy.variants[index].item, location.B)?.available;
          const want = truth.get(variant.item);
          if (a !== want || b !== want)
            broken.push(`${variant.item}: A ${a}, B ${b}, truth ${want}`);
        });
      }
      for (const product of products) {
        const link = await linkOf(f, product.id);
        const copy = await copyOf(f, product.id);
        const rows = await prisma.mediaLink.findMany({ where: { productMappingId: link.id } });
        if (copy && copy.media.length !== product.media.length)
          broken.push(`${product.id}: ${copy.media.length} of ${product.media.length} images`);
        if (rows.length !== product.media.length || rows.some((row) => row.state !== "ACTIVE"))
          broken.push(`${product.id}: image rows ${rows.map((row) => row.state).join(",")}`);
        for (const row of rows)
          if (JSON.stringify(row.stampA) !== JSON.stringify(row.stampB))
            broken.push(`${row.id}: stamps differ`);
      }
      const written = fake.catalogCalls.filter(
        (call) =>
          call.shop === f.a &&
          (WRITES.has(call.operation) ||
            (call.operation === "SyncPilotProductFields" && Array.isArray(call.variables.media))),
      );
      if (written.length) broken.push(`written back to A: ${written.map((c) => c.operation).join(",")}`);
      expect(broken).toEqual([]);
      // A world runs for minutes of simulated time; one that outlived its test would
      // keep driving the loops into the next world.
    }, 180_000);
});
