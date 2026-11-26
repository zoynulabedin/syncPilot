import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { productManualWork } from "../../../app/services/product-actions.server";
import {
  rearmNow,
  runProductSchedulerOnce,
} from "../../../app/services/product-scheduler.server";
import {
  queueJob,
  runWorkerOnce,
} from "../../../app/services/sync-engine.server";
import { useSimulatedClock } from "../simulated-clock";
import { delivery, drainIntake, gid } from "../two-way-fixtures";
import { fake } from "./fake-products";
import {
  passes,
  productPair,
  runJobs,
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

describe.skipIf(!process.env.TEST_DATABASE_URL)("the scheduler", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    fake.before = undefined;
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("turns a storm of 5,000 deliveries for 500 products into at most one pass per link version, and no import", async () => {
    const f = await productPair();
    const links = [];
    for (let i = 0; i < 500; i++) links.push(await twins(f));
    const at = await databaseNow();
    for (let round = 0; round < 10; round++)
      await prisma.webhookEvent.createMany({
        data: links.map(({ b }, i) => ({
          shopDomain: f.b,
          deliveryId: randomUUID(),
          topic: "PRODUCTS_UPDATE",
          resourceId: b.id,
          catalogHash: `catalog-${round}-${i}`,
          stockHash: "stock",
          signedUpdatedAt: new Date(at.getTime() + round * 1000),
        })),
      });
    await drainIntake();
    await clock.advance(61_000);
    expect((await runProductSchedulerOnce()).passes).toBe(500);
    expect((await runProductSchedulerOnce()).passes).toBe(0);
    expect(await runJobs()).toBe(500);
    expect((await runProductSchedulerOnce()).passes).toBe(0);
    const jobs = await prisma.syncJob.groupBy({
      by: ["linkId"],
      where: { workspaceId: f.workspaceId, operation: "PRODUCT_PASS" },
      _count: true,
    });
    expect(jobs).toHaveLength(500);
    expect(jobs.every((row) => row._count === 1)).toBe(true);
    expect(fake.mutations()).toEqual([]);
    expect(
      await prisma.syncJob.count({
        where: {
          workspaceId: f.workspaceId,
          operation: { in: ["CATALOG_IMPORT", "WEBHOOK_REFRESH"] },
        },
      }),
    ).toBe(0);
    expect(
      await prisma.catalogSnapshot.count({
        where: { shopDomain: { in: [f.a, f.b] } },
      }),
    ).toBe(0);
  }, 600_000);

  it("schedules a pass only in run mode, carrying trigger owner while the pair's window is open", async () => {
    const f = await productPair();
    const { a, link } = await twins(f);
    const cases: [string, object, object, string | null][] = [
      ["OFF", { status: "OFF" }, { SYNC: true, AUTOMATIC: true }, null],
      [
        "paused by the owner, no window",
        { status: "PAUSED", pauseReason: "OWNER", pausedFrom: "ON" },
        { SYNC: true, AUTOMATIC: true },
        null,
      ],
      ["ON, AUTOMATIC off", { status: "ON" }, { SYNC: true }, null],
      ["ON, SYNC off", { status: "ON" }, { AUTOMATIC: true }, null],
      [
        "ON, AUTOMATIC off, window open",
        { status: "ON", manualUntil: new Date("2999-01-01") },
        { SYNC: true },
        "owner",
      ],
      ["watching", { status: "OBSERVING" }, {}, "automatic"],
      ["ON", { status: "ON" }, { SYNC: true, AUTOMATIC: true }, "automatic"],
    ];
    for (const [name, automation, on, expected] of cases) {
      await prisma.syncJob.deleteMany({ where: { linkId: link.id } });
      await prisma.dirtyResource.deleteMany({
        where: { productMappingId: link.id },
      });
      await prisma.pairAutomation.update({
        where: { id: f.automation!.id },
        data: {
          status: "ON",
          pauseReason: null,
          pausedFrom: null,
          manualUntil: null,
          ...automation,
        },
      });
      switches(on);
      await fake.edit(f.a, a.id, { title: name });
      await drainIntake();
      await clock.advance(6_000);
      await runProductSchedulerOnce();
      const queued = await passes(link.id);
      expect([name, queued.length]).toEqual([name, expected ? 1 : 0]);
      if (expected)
        expect([name, (queued[0].payload as { trigger?: string }).trigger ?? "automatic"]).toEqual([
          name,
          expected,
        ]);
    }
  });

  it("schedules NEW_PRODUCT for a dirty row whose product no link holds (package 4), which drops a product that is gone", async () => {
    const f = await productPair();
    const stranger = gid("Product", "unlinked-1");
    await delivery(f.a, "PRODUCTS_CREATE", { resourceId: stranger });
    await settle(clock);
    expect(
      await prisma.dirtyResource.findFirstOrThrow({
        where: { shopDomain: f.a, gid: stranger },
      }),
    ).toMatchObject({ productMappingId: null, version: 1n, queuedVersion: 1n, processedVersion: 1n });
    const jobs = await prisma.syncJob.findMany({ where: { workspaceId: f.workspaceId } });
    expect(jobs.map((job) => [job.operation, job.status])).toEqual([
      ["NEW_PRODUCT", "SUCCEEDED"],
    ]);
  });

  it("marks queued only the rows it queued: the other store's row keeps its settle window", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    await fake.edit(f.a, a.id, { title: "From A" });
    await drainIntake();
    await clock.advance(4_000);
    await fake.edit(f.b, b.id, { vendor: "From B" });
    await drainIntake();
    await clock.advance(2_000);
    // A's row is due, B's still settling.
    expect((await runProductSchedulerOnce()).passes).toBe(1);
    const rows = await prisma.dirtyResource.findMany({
      where: { productMappingId: link.id },
    });
    const row = (shop: string) => rows.find((item) => item.shopDomain === shop)!;
    expect(row(f.a).queuedVersion).toBe(row(f.a).version);
    expect(row(f.b).queuedVersion).toBeLessThan(row(f.b).version);
    // So the product half of a manual sync still counts B's row as waiting.
    expect(
      await productManualWork(prisma, {
        workspaceId: f.workspaceId,
        pair: f.pair,
        since: await databaseNow(),
      }),
    ).toMatchObject({ waiting: 1 });
    await settle(clock);
    expect(fake.get(f.b, b.id)!.title).toBe("From A");
    expect(fake.get(f.a, a.id)!.vendor).toBe("From B");
    const after = await prisma.dirtyResource.findMany({
      where: { productMappingId: link.id },
    });
    expect(after.every((item) => item.queuedVersion === item.version)).toBe(true);
  });

  it("re-arms a dirty row whose pass was cancelled", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    await fake.edit(f.a, a.id, { title: "After a cancel" });
    await drainIntake();
    await clock.advance(6_000);
    await runProductSchedulerOnce();
    const [job] = await passes(link.id);
    await prisma.syncJob.update({
      where: { id: job.id },
      data: { status: "CANCELLED" },
    });
    rearmNow();
    await runProductSchedulerOnce();
    await settle(clock);
    expect(fake.get(f.b, b.id)!.title).toBe("After a cancel");
  });

  it("runs one link's passes strictly in turn under two workers, and a queued pass behind a running one holds no other link back", async () => {
    const f = await productPair();
    const one = await twins(f);
    const two = await twins(f);
    const now = await databaseNow();
    const queue = (linkId: string, n: number) =>
      prisma.$transaction((tx) =>
        queueJob(tx, {
          idempotencyKey: `test:${linkId}:${n}`,
          workspaceId: f.workspaceId,
          operation: "PRODUCT_PASS",
          sourceShop: f.a,
          targetShop: f.b,
          lane: 0,
          linkId,
          payload: { full: true },
          availableAt: new Date(now.getTime() - 10_000 + n),
        }),
      );
    const first = await queue(one.link.id, 1);
    const second = await queue(one.link.id, 2);
    const other = await queue(two.link.id, 3);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    fake.before = async (call) => {
      if (call.variables.id === one.a.id) await held;
    };
    const running = runWorkerOnce("worker-1");
    // Wait until worker 1 holds the first pass.
    for (let i = 0; i < 100; i++) {
      const job = await prisma.syncJob.findUniqueOrThrow({
        where: { id: first.id },
      });
      if (job.status === "RUNNING") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await runWorkerOnce("worker-2")).toMatchObject({
      processed: true,
      jobId: other.id,
    });
    expect(await runWorkerOnce("worker-2")).toMatchObject({ processed: false });
    release();
    expect(await running).toMatchObject({ jobId: first.id });
    expect(await runWorkerOnce("worker-2")).toMatchObject({
      jobId: second.id,
    });
  });
});
