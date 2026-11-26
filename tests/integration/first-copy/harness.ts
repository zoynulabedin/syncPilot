import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import {
  rearmNow,
  runProductSchedulerOnce,
} from "../../../app/services/product-scheduler.server";
import { runStockOnce } from "../../../app/services/stock-lane.server";
import {
  latestPreview,
  mapProposedLocations,
  requestSwitchOnPreview,
  startPair,
} from "../../../app/services/switch-on.server";
import { runWorkerOnce } from "../../../app/services/sync-engine.server";
import type { useSimulatedClock } from "../simulated-clock";
import { syncingPair, type Pair } from "../two-way-fixtures";
import { fake } from "./fake-catalog";

/**
 * Drives the first copy and new products against the catalog fake on real PostgreSQL
 * with the simulated clock: the stock loop (intake, seed, keys, sweeps), the scheduler
 * and the job loop, one exported step at a time, and the clock jumps to whatever is due
 * next. No test sleeps.
 */
export type Clock = ReturnType<typeof useSimulatedClock>;
export const SECOND = 1000,
  MINUTE = 60_000,
  HOUR = 3_600_000;
const FAR = "2999-01-01T00:00:00.000Z";

export const owner = (f: Pair) => ({
  shop: f.a,
  userId: "101",
  role: "OWNER" as const,
});

export function switches(
  on: { SYNC?: boolean; INVENTORY?: boolean; AUTOMATIC?: boolean; DELETE?: boolean } = {
    SYNC: true,
    INVENTORY: true,
    AUTOMATIC: true,
  },
) {
  vi.stubEnv("SYNC_WRITE_ENABLED", on.SYNC ? "true" : "false");
  vi.stubEnv("INVENTORY_WRITE_ENABLED", on.INVENTORY ? "true" : "false");
  vi.stubEnv("AUTOMATIC_SYNC_ENABLED", on.AUTOMATIC ? "true" : "false");
  vi.stubEnv("PRODUCT_DELETE_ENABLED", on.DELETE ? "true" : "false");
}

/** Every earlier pair is turned off and its work parked, so only this test's runs. */
export async function isolate() {
  await prisma.pairAutomation.updateMany({ data: { status: "OFF" } });
  await prisma.firstCopyRun.updateMany({
    where: { status: "RUNNING" },
    data: { status: "PARTIAL" },
  });
  await prisma.syncJob.updateMany({
    where: { status: { in: ["PENDING", "RETRY"] } },
    data: { availableAt: new Date(FAR) },
  });
  await prisma.webhookEvent.updateMany({
    where: { status: "RECEIVED" },
    data: { status: "IGNORED", outcome: "TEST_PARKED" },
  });
}

/** A live worker, as the switch-on checks need one. */
export async function heartbeat() {
  await prisma.workerHeartbeat.upsert({
    where: { id: "copy-worker" },
    create: { id: "copy-worker", status: "RUNNING", seenAt: await databaseNow() },
    update: { seenAt: await databaseNow(), status: "RUNNING" },
  });
}

/** A fresh pair: paired and verified, with no PairAutomation row yet, and two empty stores. */
export async function freshPair() {
  await isolate();
  const f = await syncingPair(null);
  fake.shop(f.a);
  fake.shop(f.b);
  await heartbeat();
  return f;
}

/** The pair's automation, with no product sweeps on their cadence (a test asks for them). */
export async function quietSweeps(f: Pair) {
  await prisma.pairAutomation.updateMany({
    where: { storePairId: f.pair.id },
    data: {
      sweepState: {
        products: {
          A: { changedQueuedAt: FAR, fullQueuedAt: FAR },
          B: { changedQueuedAt: FAR, fullQueuedAt: FAR },
        },
        nightly: FAR,
        rolling: { A: FAR, B: FAR },
        changed: { A: FAR, B: FAR },
      },
    },
  });
}

export class Driver {
  worker = `copy-${randomUUID()}`;
  constructor(
    public f: Pair,
    public clock: Clock,
  ) {}
  get scope() {
    return { workspaceIds: [this.f.workspaceId] };
  }
  async sync() {
    fake.syncClock(await databaseNow());
  }
  /** Stock deliveries that are due become WebhookEvent rows, as the routes store them. */
  private async deliverStock() {
    const shops = new Set([this.f.a, this.f.b]);
    const due = fake.due().filter((delivery) => shops.has(delivery.shop));
    for (const delivery of due)
      await prisma.webhookEvent.create({
        data: {
          shopDomain: delivery.shop,
          deliveryId: randomUUID(),
          topic: delivery.topic,
          resourceId: delivery.item,
          locationGid: delivery.location ?? null,
          signedUpdatedAt: delivery.updatedAt,
        },
      });
    return due.length;
  }
  /** One step of each loop. Returns whether anything ran. */
  async step() {
    await this.sync();
    fake.landStalled();
    const delivered = await this.deliverStock();
    const stock = await runStockOnce(this.worker, this.scope);
    const scheduled = await runProductSchedulerOnce();
    let ran = 0;
    for (; ran < 500; ran++)
      if (!(await runWorkerOnce(this.worker)).processed) break;
    await this.sync();
    return (
      delivered +
        stock.intake.processed +
        stock.worked +
        stock.seeded +
        ran +
        scheduled.passes +
        scheduled.newProducts >
      0
    );
  }
  /** The next time something of this pair is due, after now. */
  private async next(now: Date) {
    const ws = this.f.workspaceId;
    const [row] = await prisma.$queryRaw<{ next: Date | null }[]>`
      SELECT min(t) AS next FROM (
        SELECT min("availableAt") AS t FROM "SyncJob"
          WHERE "workspaceId" = ${ws} AND status IN ('PENDING','RETRY') AND "availableAt" > ${now}::timestamp
        UNION ALL
        SELECT min("wakeAt") FROM "StockKey" WHERE "workspaceId" = ${ws} AND "wakeAt" > ${now}::timestamp
        UNION ALL
        SELECT min("nextRunAt") FROM "DirtyResource"
          WHERE "workspaceId" = ${ws} AND version > "queuedVersion" AND "nextRunAt" > ${now}::timestamp
      ) x`;
    const times = [row?.next?.getTime(), fake.nextDelivery() ?? undefined].filter(
      (time): time is number => time !== undefined && time > now.getTime(),
    );
    return times.length ? Math.min(...times) : null;
  }
  /** Runs the loops for `ms` of simulated time, or until `until` holds. */
  async run(
    ms: number,
    until?: () => Promise<boolean> | boolean,
    idleMs = 30 * SECOND,
  ) {
    const start = (await databaseNow()).getTime();
    for (let round = 0; round < 3000; round++) {
      const busy = await this.step();
      if (until && (await until())) return true;
      const now = await databaseNow();
      if (now.getTime() - start >= ms) return false;
      if (busy) continue;
      const next = await this.next(now);
      const target = Math.min(
        start + ms,
        next ?? now.getTime() + idleMs,
        now.getTime() + idleMs,
      );
      await this.clock.advance(Math.max(1, target - now.getTime()));
      rearmNow();
    }
    throw new Error("The stores never settled");
  }
}

/** The one-click location map, a preview, and Start: switch-on as the owner does it. */
export async function switchOn(
  d: Driver,
  options: {
    trialTag?: string;
    publications?: { A: string[]; B: string[] };
    start?: boolean;
    winners?: Record<string, "A" | "B">;
    /** The Start form's optional approval of deletes that reach the copy store. */
    approveDeletes?: boolean;
  } = {},
) {
  const { f } = d;
  if (!(await prisma.locationMapping.count({ where: { workspaceId: f.workspaceId } })))
    await mapProposedLocations(owner(f));
  const preview = await previewNow(d, options.trialTag);
  if (options.start === false) return { preview };
  const started = await startPair(owner(f), {
    previewId: preview.id,
    noOtherWriter: true,
    oversell: true,
    publications: options.publications ?? {
      A: preview.figures.publications.A.filter((p) => p.selected).map((p) => p.id),
      B: preview.figures.publications.B.filter((p) => p.selected).map((p) => p.id),
    },
    winners: options.winners,
    ...(options.approveDeletes ? { approveDeletes: true } : {}),
  });
  await quietSweeps(f);
  return { preview, started };
}

/** Asks for a preview and runs the imports and the preview job until it is written. */
export async function previewNow(d: Driver, trialTag?: string) {
  const before = (await latestPreview(d.f.workspaceId)).preview?.id ?? null;
  await requestSwitchOnPreview(owner(d.f), trialTag ? { trialTag } : {});
  await d.run(10 * MINUTE, async () => {
    const latest = (await latestPreview(d.f.workspaceId)).preview;
    return !!latest && latest.id !== before;
  }, 5 * SECOND);
  const { preview } = await latestPreview(d.f.workspaceId);
  if (!preview || preview.id === before) throw new Error("No preview was written");
  return preview;
}

/** The latest FirstCopyRun of the pair. */
export const latestRun = (f: Pair) =>
  prisma.firstCopyRun.findFirst({
    where: { workspaceId: f.workspaceId },
    orderBy: { startedAt: "desc" },
  });
/** Runs until the latest first copy has ended. */
export async function untilCopied(d: Driver, ms = 2 * HOUR) {
  const done = await d.run(ms, async () => {
    const run = await latestRun(d.f);
    return !!run && run.status !== "RUNNING";
  });
  if (!done) throw new Error("The first copy never ended");
  return (await latestRun(d.f))!;
}

export const links = (f: Pair) =>
  prisma.productMapping.findMany({
    where: { workspaceId: f.workspaceId },
    include: { linkSides: true },
    orderBy: { createdAt: "asc" },
  });
/** The link holding this origin product. */
export const linkOf = (f: Pair, gid: string) =>
  prisma.productMapping.findFirstOrThrow({
    where: {
      workspaceId: f.workspaceId,
      OR: [{ sourceProductGid: gid }, { targetProductGid: gid }],
    },
    include: { linkSides: true },
  });
/** The copy of a product, found in the other store by its marker. */
export async function copyOf(f: Pair, gid: string) {
  const link = await linkOf(f, gid);
  const other = link.sourceProductGid === gid ? f.b : f.a;
  return fake.products(other).find((product) => product.marker === link.linkKey);
}
