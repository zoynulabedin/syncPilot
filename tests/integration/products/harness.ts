import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import prisma from "../../../app/db.server";
import { saveMapping } from "../../../app/services/control-plane.server";
import { runProductSchedulerOnce } from "../../../app/services/product-scheduler.server";
import { runWorkerOnce } from "../../../app/services/sync-engine.server";
import { drainIntake, syncingPair, type Pair } from "../two-way-fixtures";
import { fake, type FakeProduct } from "./fake-products";

/**
 * Drives the product passes against the fake (section 13's harness): intake, the
 * scheduler and the job loop, one step at a time, with the database's simulated clock
 * moved past each debounce. Nothing sleeps.
 */

export const owner = (f: Pair) => ({
  shop: f.a,
  userId: "101",
  role: "OWNER" as const,
});
const FAR = "2999-01-01T00:00:00.000Z";
const noSweeps = {
  products: {
    A: { changedQueuedAt: FAR, fullQueuedAt: FAR },
    B: { changedQueuedAt: FAR, fullQueuedAt: FAR },
  },
};

export function switches(
  on: { SYNC?: boolean; AUTOMATIC?: boolean; DELETE?: boolean } = {
    SYNC: true,
    AUTOMATIC: true,
  },
) {
  vi.stubEnv("SYNC_WRITE_ENABLED", on.SYNC ? "true" : "false");
  vi.stubEnv("AUTOMATIC_SYNC_ENABLED", on.AUTOMATIC ? "true" : "false");
  vi.stubEnv("PRODUCT_DELETE_ENABLED", on.DELETE ? "true" : "false");
}

/** Every earlier fixture's pair is turned off and its work parked, so only this test's runs. */
export async function isolate() {
  await prisma.pairAutomation.updateMany({ data: { status: "OFF" } });
  await prisma.syncJob.updateMany({
    where: { status: { in: ["PENDING", "RETRY"] } },
    data: { availableAt: new Date(FAR) },
  });
  await prisma.webhookEvent.updateMany({
    where: { status: "RECEIVED" },
    data: { status: "IGNORED", outcome: "TEST_PARKED" },
  });
}

/** A paired, ON pair turned on by store A's owner, with store A the origin. */
export async function productPair(
  options: { status?: string; sweeps?: boolean } = {},
) {
  await isolate();
  const f = await syncingPair(options.status ?? "ON");
  await prisma.pairAutomation.update({
    where: { id: f.automation!.id },
    data: {
      turnedOnBy: `${f.a}:101`,
      originSide: "A",
      sweepState: options.sweeps ? {} : noSweeps,
    },
  });
  return f;
}

/** Links two fake products through the real manual link transaction. */
export async function link(
  f: Pair,
  a: FakeProduct,
  b: FakeProduct,
  winner: string = f.a,
) {
  return saveMapping(owner(f), {
    kind: "PRODUCT",
    sourceShop: f.a,
    targetShop: f.b,
    sourceGid: a.id,
    targetGid: b.id,
    winner,
  });
}

const fieldsOf = (product: FakeProduct) => ({
  title: product.title,
  handle: product.handle,
  status: product.status,
  descriptionHtml: product.descriptionHtml,
  vendor: product.vendor,
  productType: product.productType,
  seoTitle: product.seoTitle,
  seoDescription: product.seoDescription,
  categoryId: product.categoryId,
});

/**
 * A settled link written straight to the database, each side's base its own product's
 * fields: as a link looks after its first pass. For tests that need many links.
 */
export async function settledLink(f: Pair, a: FakeProduct, b: FakeProduct) {
  const row = await prisma.productMapping.create({
    data: {
      workspaceId: f.workspaceId,
      sourceShopDomain: f.a,
      sourceProductGid: a.id,
      targetShopDomain: f.b,
      targetProductGid: b.id,
      linkKey: randomUUID(),
      state: "ACTIVE",
      verifiedAt: new Date(),
      tagBase: [...a.tags].sort(),
    },
  });
  await prisma.linkSide.createMany({
    data: [
      {
        productMappingId: row.id,
        side: "A",
        shopDomain: f.a,
        base: fieldsOf(a),
        lastReadUpdatedAt: new Date(a.updatedAt),
      },
      {
        productMappingId: row.id,
        side: "B",
        shopDomain: f.b,
        base: fieldsOf(b),
        lastReadUpdatedAt: new Date(b.updatedAt),
      },
    ],
  });
  return row;
}

/** Twin products, the same in both stores, and their settled link. */
export async function twins(f: Pair, fields: Partial<FakeProduct> = {}) {
  const a = fake.product(f.a, fields);
  const b = fake.product(f.b, { ...fields, handle: a.handle });
  const row = await settledLink(f, a, b);
  return { a, b, link: row };
}

type Clock = { advance: (ms: number) => Promise<void> };
/** Moves the database's clock and Shopify's together, as real time moves both. */
export async function advance(clock: Clock, ms: number) {
  await clock.advance(ms);
  fake.time += ms;
}
/** Runs every job that is due, up to a bound. */
export async function runJobs(worker = "products-worker", bound = 2000) {
  let ran = 0;
  for (; ran < bound; ran++) {
    const result = await runWorkerOnce(worker);
    if (!result.processed) break;
  }
  return ran;
}

/**
 * Intake, the clock past the debounce, the scheduler, the jobs, until two quiet rounds
 * in a row. Returns the rounds it took.
 */
export async function settle(clock: Clock, rounds = 40, stepMs = 6_000) {
  let quiet = 0;
  for (let round = 0; round < rounds; round++) {
    await drainIntake();
    await advance(clock, stepMs);
    const scheduled = await runProductSchedulerOnce();
    const ran = await runJobs();
    const waiting = await prisma.webhookEvent.count({
      where: { status: "RECEIVED" },
    });
    if (!ran && !scheduled.passes && !scheduled.sweeps && !waiting) {
      if (++quiet >= 2) return round;
    } else quiet = 0;
  }
  throw new Error("The stores never settled");
}

export const reload = (id: string) =>
  prisma.productMapping.findUniqueOrThrow({
    where: { id },
    include: { linkSides: true },
  });
export const passes = (linkId: string) =>
  prisma.syncJob.findMany({
    where: { linkId, operation: "PRODUCT_PASS" },
    orderBy: { createdAt: "asc" },
  });
export const overwrites = (linkId: string) =>
  prisma.syncConflict.findMany({
    where: { resourceId: linkId, code: "AUTO_OVERWRITE" },
    orderBy: { createdAt: "asc" },
  });
