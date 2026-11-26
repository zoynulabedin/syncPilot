import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { passHooks } from "../../../app/services/product-pass.server";
import { runProductSchedulerOnce } from "../../../app/services/product-scheduler.server";
import { useSimulatedClock } from "../simulated-clock";
import { drainIntake } from "../two-way-fixtures";
import { fake, type FakeProduct } from "./fake-products";
import {
  advance,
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

/**
 * Crash enumeration on real code (section 13), for the fields and tags scripts: the
 * worker dies at each effect boundary of a mutation, under each of three write
 * outcomes. A crash leaves what it leaves in the database (the job RUNNING with a lease
 * that will lapse); a later worker recovers the lease and the stores must still end the
 * same, with each change applied, every intent closed, and nothing written twice that
 * a read could have resolved.
 */
const POINTS = ["intent-committed", "mutation-returned", "bases-committed"] as const;
const OUTCOMES = ["landed", "lostResponse", "lostRequest"] as const;
class Crash extends Error {}

const SCRIPTS: Record<
  string,
  {
    operation: string;
    apply: Partial<FakeProduct>;
    check: (product: FakeProduct) => boolean;
  }
> = {
  fields: {
    operation: "SyncPilotProductFields",
    apply: { title: "After the crash" },
    check: (product) => product.title === "After the crash",
  },
  tags: {
    operation: "SyncPilotTagsAdd",
    apply: { tags: ["crash-tag"] },
    check: (product) => product.tags.includes("crash-tag"),
  },
};

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "crashes at every effect boundary of a product write",
  () => {
    const clock = useSimulatedClock();
    beforeEach(() => {
      fake.reset();
      switches();
    });
    afterEach(async () => {
      passHooks.effect = undefined;
      vi.unstubAllEnvs();
      await clock.reset();
    });
    afterAll(() => prisma.$disconnect());

    for (const [name, script] of Object.entries(SCRIPTS))
      for (const point of POINTS)
        for (const outcome of OUTCOMES)
          it(`${name}: a crash at ${point}, the write ${outcome}`, async () => {
            const f = await productPair();
            const { a, b, link } = await twins(f);
            if (outcome !== "landed") fake.fault(script.operation, outcome);
            let crashed = false;
            passHooks.effect = (at) => {
              if (at !== point || crashed) return;
              crashed = true;
              throw new Crash(at);
            };
            await fake.edit(f.a, a.id, script.apply);
            let recovered = false;
            for (let round = 0; round < 20; round++) {
              await drainIntake();
              await advance(clock, 6_000);
              await runProductSchedulerOnce();
              await runJobs();
              if (crashed && !recovered) {
                recovered = true;
                // What a dead worker leaves: the job RUNNING under a lease that lapses.
                const [job] = await passes(link.id);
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
            expect(script.check(fake.get(f.b, b.id)!)).toBe(true);
            expect(script.check(fake.get(f.a, a.id)!)).toBe(true);
            expect(
              await prisma.writeIntent.count({
                where: { productMappingId: link.id, status: "PENDING" },
              }),
            ).toBe(0);
            // A landed write is found by a read, never sent again.
            const sent = fake.mutations(script.operation).length;
            expect(sent).toBe(outcome === "lostRequest" ? 2 : 1);
            expect(fake.mutations().filter((call) => call.shop === f.a)).toEqual(
              [],
            );
          });
  },
);
