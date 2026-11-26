import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { imageHooks } from "../../../app/services/image-pass.server";
import { runProductSchedulerOnce } from "../../../app/services/product-scheduler.server";
import { useSimulatedClock } from "../simulated-clock";
import { drainIntake } from "../two-way-fixtures";
import { fake, type FakeProduct } from "../products/fake-products";
import { advance, runJobs, settle, switches } from "../products/harness";
import { crossedMedia, image, installMedia, media } from "./fake-media";
import { imageWrites, linkedImages, named } from "./harness";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("../products/fake-products");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
  };
});

/**
 * Crash enumeration on real code (section 13), for the image scripts: the worker dies at
 * each effect boundary of an image write, under each of three write outcomes. A later
 * worker recovers the lease; the stores must end the same, with each change applied
 * once, every image intent closed, no image doubled and nothing written back to A.
 */
const POINTS = ["intent-committed", "mutation-returned", "bases-committed"] as const;
const OUTCOMES = ["landed", "lostResponse", "lostRequest"] as const;
class Crash extends Error {}

const stamps = (product: FakeProduct) =>
  (product.media ?? []).map((m) => `${m.width}x${m.height}-${m.fileSize}`);

type Script = {
  images: number;
  fault: string;
  operation: string;
  apply: (a: FakeProduct) => void;
  check: (a: FakeProduct, b: FakeProduct) => boolean;
};
const SCRIPTS: Record<string, Script> = {
  add: {
    images: 1,
    fault: "addImage",
    operation: "SyncPilotProductFields",
    apply: (a) => {
      a.media = [...a.media!, image({ alt: "Added" })];
    },
    check: (a, b) => JSON.stringify(stamps(a)) === JSON.stringify(stamps(b)),
  },
  alt: {
    images: 1,
    fault: "SyncPilotFileReferences",
    operation: "SyncPilotFileReferences",
    apply: (a) => {
      a.media![0].alt = "After the crash";
    },
    check: (_a, b) => b.media![0].alt === "After the crash",
  },
  remove: {
    images: 2,
    fault: "SyncPilotFileReferences",
    operation: "SyncPilotFileReferences",
    apply: (a) => {
      a.media = a.media!.slice(0, 1);
    },
    check: (a, b) => JSON.stringify(stamps(a)) === JSON.stringify(stamps(b)),
  },
  order: {
    images: 3,
    fault: "SyncPilotReorderMedia",
    operation: "SyncPilotReorderMedia",
    apply: (a) => {
      a.media = [...a.media!].reverse();
    },
    check: (a, b) => JSON.stringify(stamps(a)) === JSON.stringify(stamps(b)),
  },
};

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "crashes at every effect boundary of an image write",
  () => {
    const clock = useSimulatedClock();
    beforeEach(() => {
      fake.reset();
      media.reset();
      installMedia();
      switches();
    });
    afterEach(async () => {
      expect(fake.crossed()).toEqual([]);
      expect(crossedMedia()).toEqual([]);
      imageHooks.effect = undefined;
      vi.unstubAllEnvs();
      await clock.reset();
    });
    afterAll(() => prisma.$disconnect());

    for (const [name, script] of Object.entries(SCRIPTS))
      for (const point of POINTS)
        for (const outcome of OUTCOMES)
          it(`${name}: a crash at ${point}, the write ${outcome}`, async () => {
            const { f, a, b, link } = await linkedImages(clock, script.images);
            const before = fake.calls.length;
            if (outcome !== "landed") media.fault(script.fault, outcome);
            let crashed = false;
            imageHooks.effect = (at) => {
              if (at !== point || crashed) return;
              crashed = true;
              throw new Crash(at);
            };
            script.apply(fake.get(f.a, a.id)!);
            await fake.edit(f.a, a.id, {});
            let recovered = false;
            for (let round = 0; round < 30; round++) {
              await drainIntake();
              await advance(clock, 6_000);
              await runProductSchedulerOnce();
              await runJobs();
              if (crashed && !recovered) {
                recovered = true;
                // What a dead worker leaves: the job RUNNING under a lease that lapses.
                const job = await prisma.syncJob.findFirstOrThrow({
                  where: { linkId: link.id, operation: "PRODUCT_PASS" },
                  orderBy: { updatedAt: "desc" },
                });
                const now = await databaseNow();
                await prisma.syncJob.update({
                  where: { id: job.id },
                  data: {
                    status: "RUNNING",
                    leaseOwner: "dead-worker",
                    leaseUntil: new Date(now.getTime() - 1000),
                    completedAt: null,
                  },
                });
                await prisma.syncAttempt.updateMany({
                  where: { jobId: job.id, attempt: job.attempts },
                  data: { status: "RUNNING", completedAt: null, errorCode: null },
                });
                await advance(clock, 121_000);
              }
            }
            await settle(clock, 60);
            const storeA = fake.get(f.a, a.id)!,
              storeB = fake.get(f.b, b.id)!;
            expect(script.check(storeA, storeB)).toBe(true);
            expect(
              await prisma.writeIntent.count({
                where: { productMappingId: link.id, kind: "MEDIA", status: "PENDING" },
              }),
            ).toBe(0);
            // A landed write is found by a read, never sent again.
            const sent = fake.calls
              .slice(before)
              .filter(
                (call) =>
                  call.operation === script.operation &&
                  call.shop === f.b &&
                  (script.operation !== "SyncPilotProductFields" ||
                    Array.isArray(call.variables.media)),
              ).length;
            expect(sent).toBe(outcome === "lostRequest" ? 2 : 1);
            expect(imageWrites(f.a)).toEqual([]);
            expect(named("SyncPilotProductFields", f.a)).toEqual([]);
          });
  },
);
