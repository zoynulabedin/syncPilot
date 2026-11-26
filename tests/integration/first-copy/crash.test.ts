import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { copyHooks } from "../../../app/services/first-copy.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-catalog";
import {
  Driver,
  HOUR,
  copyOf,
  freshPair,
  latestRun,
  linkOf,
  switchOn,
  switches,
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
 * Crash enumeration on real code (section 13), for the copy script: the worker dies at
 * each effect boundary of a copy, under each of three create outcomes. A crash leaves
 * what it leaves (the job RUNNING under a lease that lapses); a later worker recovers
 * the lease, and the stores must end with one copy, its stock equal, every intent
 * closed, no create sent twice that a lookup by custom ID could have found, and its two
 * images (package 6) each copied once with its row ACTIVE and no poll left behind.
 */
const POINTS = ["claims-committed", "sent-marked", "response", "committed"] as const;
const OUTCOMES = ["landed", "lostResponse", "lostRequest"] as const;
class Crash extends Error {}

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "crashes at every effect boundary of a copy",
  () => {
    const clock = useSimulatedClock();
    beforeEach(() => {
      fake.reset();
      switches();
    });
    afterEach(async () => {
      copyHooks.effect = undefined;
      vi.unstubAllEnvs();
      await clock.reset();
    });
    afterAll(() => prisma.$disconnect());

    for (const point of POINTS)
      for (const outcome of OUTCOMES)
        it(`a crash at ${point}, the create ${outcome}`, async () => {
          const f = await freshPair();
          const d = new Driver(f, clock);
          const hat = fake.product(f.a, { variants: [{ stock: 6 }], images: 2 });
          if (outcome !== "landed") fake.createFaults.push({ kind: outcome });
          let crashed = false;
          copyHooks.effect = (at) => {
            if (at !== point || crashed) return;
            crashed = true;
            throw new Crash(at);
          };
          await switchOn(d);
          let recovered = false;
          const ended = await d.run(2 * HOUR, async () => {
            if (crashed && !recovered) {
              recovered = true;
              // What a dead worker leaves: the copy RUNNING under a lease that lapses.
              const job = await prisma.syncJob.findFirstOrThrow({
                where: { workspaceId: f.workspaceId, operation: "PRODUCT_COPY" },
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
              return false;
            }
            return (await latestRun(f))?.status !== "RUNNING";
          });
          expect(ended).toBe(true);
          const link = await linkOf(f, hat.id);
          expect(link.state).toBe("ACTIVE");
          expect(fake.products(f.b)).toHaveLength(1);
          const copy = (await copyOf(f, hat.id))!;
          expect(fake.level(f.b, copy.variants[0].item, fake.location(f.b))!.available).toBe(6);
          expect(
            await prisma.writeIntent.count({
              where: { productMappingId: link.id, status: "PENDING" },
            }),
          ).toBe(0);
          expect(fake.creates()).toHaveLength(outcome === "lostRequest" ? 2 : 1);
          // The images: each copied once, its row ACTIVE, no poll still waiting.
          await d.run(10 * 60_000, async () =>
            (await prisma.mediaLink.count({ where: { productMappingId: link.id, state: "ACTIVE" } })) === 2,
          );
          expect(copy.media).toHaveLength(2);
          expect(
            (await prisma.mediaLink.findMany({ where: { productMappingId: link.id } })).map((r) => r.state),
          ).toEqual(["ACTIVE", "ACTIVE"]);
          expect(
            await prisma.syncJob.count({
              where: { linkId: link.id, operation: "MEDIA_FOLLOWUP", status: { in: ["PENDING", "RETRY", "RUNNING"] } },
            }),
          ).toBe(0);
        });
  },
);
