import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import prisma from "../../../app/db.server";
import { saveMapping } from "../../../app/services/control-plane.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { runProductSchedulerOnce } from "../../../app/services/product-scheduler.server";
import { runStockOnce } from "../../../app/services/stock-lane.server";
import { runWorkerOnce } from "../../../app/services/sync-engine.server";
import { productPair } from "../products/harness";
import { drainIntake, mappedLocation, type Pair } from "../two-way-fixtures";
import { fake, type FakeProduct, type FakeVariant } from "./fake-variants";

/**
 * Drives package 5's suites: intake, the scheduler, the job loop and the stock loop, one
 * step at a time, with the database's simulated clock and both fakes moved together.
 */

export const owner = (f: Pair) => ({
  shop: f.a,
  userId: "101",
  role: "OWNER" as const,
});

/** The four switches; INVENTORY on by default here, because variants carry tracking. */
export function switches(
  on: Partial<Record<"SYNC" | "INVENTORY" | "AUTOMATIC" | "DELETE", boolean>> = {},
) {
  const all = { SYNC: true, INVENTORY: true, AUTOMATIC: true, DELETE: false, ...on };
  vi.stubEnv("SYNC_WRITE_ENABLED", all.SYNC ? "true" : "false");
  vi.stubEnv("INVENTORY_WRITE_ENABLED", all.INVENTORY ? "true" : "false");
  vi.stubEnv("AUTOMATIC_SYNC_ENABLED", all.AUTOMATIC ? "true" : "false");
  vi.stubEnv("PRODUCT_DELETE_ENABLED", all.DELETE ? "true" : "false");
}

export type VariantWorld = Pair & {
  location: { id: string; A: string; B: string };
};

/** An ON pair turned on by store A's owner, store A the origin, one mapped location. */
export async function variantPair(
  options: { status?: string } = {},
): Promise<VariantWorld> {
  const f = await productPair({ status: options.status });
  const row = await mappedLocation(f);
  fake.stock.store(f.a).locations.set(row.sourceLocationGid, { active: true });
  fake.stock.store(f.b).locations.set(row.targetLocationGid, { active: true });
  return {
    ...f,
    location: { id: row.id, A: row.sourceLocationGid, B: row.targetLocationGid },
  };
}

/** Links two fake products through the real manual link transaction. */
export function link(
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

/**
 * The same product in both stores, variant for variant with equal fields and SKUs,
 * stocked at the mapped location, linked by hand with store A winning, and settled.
 */
export async function twins(
  clock: Clock,
  f: VariantWorld,
  sizes: string[] = ["M", "L"],
  options: {
    stock?: number;
    fields?: Partial<FakeVariant>;
    settle?: boolean;
  } = {},
) {
  const stock = options.stock ?? 10;
  const a = fake.product(
    f.a,
    sizes.map((size) => ({ size, ...options.fields })),
    {},
    { location: f.location.A, available: stock },
  );
  const b = fake.product(
    f.b,
    a.variants.map((variant) => ({
      ...options.fields,
      size: variant.options[0].value,
      sku: variant.sku,
      price: variant.price,
    })),
    { handle: a.handle },
    { location: f.location.B, available: stock },
  );
  const saved = await link(f, a, b);
  if (options.settle ?? true) await settle(clock, f);
  return { a, b, link: saved };
}

/** Approves deletes from `side`'s store to the other's, as package 7's action will. */
export async function approve(f: Pair, side: "A" | "B") {
  await prisma.pairAutomation.update({
    where: { id: f.automation!.id },
    data:
      side === "A"
        ? { deleteAtoB: { by: `${f.a}:101`, at: new Date().toISOString() } }
        : { deleteBtoA: { by: `${f.b}:202`, at: new Date().toISOString() } },
  });
}

type Clock = { advance: (ms: number) => Promise<void> };
export async function advance(clock: Clock, ms: number) {
  await clock.advance(ms);
  fake.time += ms;
  fake.stock.syncClock(await databaseNow());
}

async function runJobs(worker: string, bound = 500) {
  let ran = 0;
  for (; ran < bound; ran++) if (!(await runWorkerOnce(worker)).processed) break;
  return ran;
}

/** Intake, scheduler, jobs and the stock loop, until two quiet rounds in a row. */
export async function settle(
  clock: Clock,
  f: Pair,
  options: { rounds?: number; stepMs?: number } = {},
) {
  const scope = { workspaceIds: [f.workspaceId] };
  const worker = `variants-${f.workspaceId}`;
  let quiet = 0;
  for (let round = 0; round < (options.rounds ?? 60); round++) {
    fake.stock.syncClock(await databaseNow());
    fake.stock.landStalled();
    const stockDeliveries = await fake.deliverStock([f.a, f.b]);
    await drainIntake();
    await advance(clock, options.stepMs ?? 6_000);
    const scheduled = await runProductSchedulerOnce();
    const ran = await runJobs(worker);
    const stock = await runStockOnce(worker, scope);
    const waiting = await prisma.webhookEvent.count({
      where: { status: "RECEIVED" },
    });
    const busy =
      ran ||
      scheduled.passes ||
      stockDeliveries ||
      waiting ||
      stock.worked ||
      stock.seeded ||
      stock.intake.processed;
    if (!busy) {
      if (++quiet >= 3) return round;
    } else quiet = 0;
  }
  throw new Error("The stores never settled");
}

export const variantRows = (linkId: string) =>
  prisma.variantMapping.findMany({
    where: { productMappingId: linkId },
    orderBy: { createdAt: "asc" },
  });
export const keysOf = (variantMappingId: string) =>
  prisma.stockKey.findMany({
    where: { variantMappingId },
    include: { sides: { orderBy: { side: "asc" } } },
    orderBy: { createdAt: "asc" },
  });
export const conflicts = (linkId: string, code?: string) =>
  prisma.syncConflict.findMany({
    where: { resourceId: linkId, ...(code ? { code } : {}) },
    orderBy: { createdAt: "asc" },
  });
export const level = (shop: string, item: string, location: string) =>
  fake.stock.level(shop, item, location)?.available;
export const holdsOf = async (f: Pair) =>
  (
    await prisma.pairAutomation.findUniqueOrThrow({
      where: { id: f.automation!.id },
    })
  ).holds as Record<string, { held: boolean; count?: number; links?: string[] }>;
export const limit = (f: Pair, guard: Record<string, number>) =>
  prisma.pairAutomation.update({
    where: { id: f.automation!.id },
    data: { limits: { guard } },
  });

export { randomUUID };
