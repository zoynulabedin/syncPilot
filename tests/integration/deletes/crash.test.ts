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
import { databaseNow } from "../../../app/services/database-clock.server";
import {
  approveDeleteDirection,
  deleteHooks,
  keepProduct,
} from "../../../app/services/delete-flow.server";
import {
  rearmNow,
  runProductSchedulerOnce,
} from "../../../app/services/product-scheduler.server";
import { useSimulatedClock } from "../simulated-clock";
import { drainIntake, type Pair } from "../two-way-fixtures";
import { fake } from "../products/fake-products";
import {
  advance,
  owner,
  productPair,
  reload,
  runJobs,
  settle,
  switches,
  twins,
} from "../products/harness";
import { deletes, personDeletes } from "./fake-deletes";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { request } = await import("./fake-deletes");
  return {
    shopifyRequest: (...args: Parameters<typeof request>) => request(...args),
  };
});

/**
 * The delete crash script and the delete profile of the random worlds (section 13). The
 * worker dies at each effect boundary of a delete, under each of three write outcomes;
 * a later worker recovers the lease, and the twin must end deleted exactly once, decided
 * by `nodes`, with its last copy saved and no intent left open.
 */
const MINUTE = 60_000;
const POINTS = ["intent-committed", "mutation-returned", "applied"] as const;
const OUTCOMES = ["landed", "lostResponse", "lostRequest"] as const;
class Crash extends Error {}

const ON = { SYNC: true, AUTOMATIC: true, DELETE: true };
const deleteJobs = (linkId: string) =>
  prisma.syncJob.findMany({
    where: { linkId, operation: "PRODUCT_DELETE" },
    orderBy: { createdAt: "asc" },
  });

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "deletes under crashes and random worlds",
  () => {
    const clock = useSimulatedClock();
    beforeEach(() => {
      fake.reset();
      deletes.reset();
      switches(ON);
      rearmNow();
    });
    afterEach(async () => {
      expect(fake.crossed()).toEqual([]);
      deleteHooks.effect = undefined;
      vi.unstubAllEnvs();
      await clock.reset();
    });
    afterAll(() => prisma.$disconnect());

    for (const point of POINTS)
      for (const outcome of OUTCOMES)
        it(`a crash at ${point}, the delete ${outcome}`, async () => {
          const f = await productPair();
          const { a, b, link } = await twins(f);
          await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
          if (outcome !== "landed") deletes.faults.push(outcome);
          let crashed = false;
          deleteHooks.effect = (at) => {
            if (at !== point || crashed) return;
            crashed = true;
            throw new Crash(at);
          };
          await personDeletes(f.b, b.id);
          await settle(clock);
          await advance(clock, 10 * MINUTE + 1000);
          let recovered = false;
          for (let round = 0; round < 20; round++) {
            await drainIntake();
            await advance(clock, 6_000);
            await runProductSchedulerOnce();
            await runJobs();
            if (crashed && !recovered) {
              recovered = true;
              // What a dead worker leaves: the job RUNNING under a lease that lapses.
              const job = (await deleteJobs(link.id)).at(-1)!;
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
          expect(crashed).toBe(true);
          expect(fake.get(f.a, a.id)).toBeUndefined();
          expect((await reload(link.id)).state).toBe("DELETED");
          expect(
            await prisma.productArchive.findFirstOrThrow({
              where: { productMappingId: link.id },
            }),
          ).toMatchObject({ status: "APPLIED", lastCopy: { source: "LIVE" } });
          expect(
            await prisma.writeIntent.count({
              where: { productMappingId: link.id, status: "PENDING" },
            }),
          ).toBe(0);
          // A delete that landed is found by nodes, never sent again; one that never
          // arrived is sent once more.
          expect(deletes.sent()).toHaveLength(
            outcome === "lostRequest" ? 2 : 1,
          );
          expect(deletes.sent().every((call) => call.shop === f.a)).toBe(true);
        });

    /** A small seeded generator, so a failing world can be run again. */
    const random = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const ACTIONS = [
      "none",
      "deleteA",
      "deleteB",
      "both",
      "editTwin",
      "keep",
      "back",
    ] as const;

    for (let seed = 1; seed <= 10; seed++)
      it(`delete profile, world ${seed}: nothing returns, nothing is deleted that a person did not delete in the other store`, async () => {
        const next = random(seed);
        const f: Pair = await productPair();
        await approveDeleteDirection(owner(f), { direction: "A_TO_B" });
        await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
        const world = [];
        for (let n = 0; n < 4; n++) {
          const pair = await twins(f);
          world.push({
            ...pair,
            action: ACTIONS[Math.floor(next() * ACTIONS.length)],
          });
        }
        const personDeleted = new Set<string>();
        for (const item of world) {
          const { a, b } = item;
          const store = { A: f.a, B: f.b };
          const side = next() < 0.5 ? "A" : "B";
          const gone = side === "A" ? a : b;
          switch (item.action) {
            case "deleteA":
              await personDeletes(f.a, a.id);
              personDeleted.add(a.id);
              break;
            case "deleteB":
            case "keep":
            case "back":
            case "editTwin":
              await personDeletes(store[side], gone.id);
              personDeleted.add(gone.id);
              break;
            case "both":
              await personDeletes(f.a, a.id);
              await personDeletes(f.b, b.id);
              personDeleted.add(a.id).add(b.id);
              break;
          }
          await advance(clock, Math.floor(next() * 3) * MINUTE);
        }
        await settle(clock);
        for (const item of world) {
          const link = await reload(item.link.id);
          const deleted = link.deletedSide === "A" ? item.a : item.b;
          const twin = link.deletedSide === "A" ? item.b : item.a;
          const twinShop = link.deletedSide === "A" ? f.b : f.a;
          if (item.action === "editTwin" && link.state === "DELETE_WAIT")
            await fake.edit(twinShop, twin.id, { title: `Edited ${seed}` });
          if (item.action === "keep" && link.state === "DELETE_WAIT")
            await keepProduct(owner(f), { linkId: link.id });
          if (item.action === "back" && link.state === "DELETE_WAIT") {
            // Shopify answers for it again before the due time: it existed after all.
            fake.stores
              .get(link.deletedSide === "A" ? f.a : f.b)!
              .set(deleted.id, deleted);
            personDeleted.delete(deleted.id);
          }
        }
        // The copies Keep it queues are parked here; deletes/copies.test.ts runs them.
        await prisma.syncJob.updateMany({
          where: { workspaceId: f.workspaceId, operation: "PRODUCT_COPY" },
          data: {
            status: "RETRY",
            availableAt: new Date("2999-01-01T00:00:00Z"),
          },
        });
        for (let pass = 0; pass < 2; pass++) {
          await advance(clock, 11 * MINUTE);
          await settle(clock, 60);
        }
        const exists = (shop: string, id: string) => !!fake.get(shop, id);
        for (const item of world) {
          const link = await reload(item.link.id);
          const a = exists(f.a, item.a.id),
            b = exists(f.b, item.b.id);
          if (link.state === "DELETED") {
            expect(a || b, `world ${seed}`).toBe(false);
            expect(
              personDeleted.has(item.a.id) || personDeleted.has(item.b.id),
            ).toBe(true);
          } else if (link.state === "ACTIVE")
            expect(a && b, `world ${seed}`).toBe(true);
          else
            expect(link.state, `world ${seed}: ${item.action}`).toBe("QUEUED");
        }
        // Every delete the app sent was of a twin a person deleted in the other store.
        for (const call of deletes.sent()) {
          const id = (call.variables.input as { id: string }).id;
          const item = world.find((w) => w.a.id === id || w.b.id === id)!;
          const other = item.a.id === id ? item.b.id : item.a.id;
          expect(personDeleted.has(other), `world ${seed}`).toBe(true);
        }
        expect(deletes.sent().length).toBeLessThanOrEqual(world.length);
        expect(
          await prisma.writeIntent.count({
            where: {
              productMapping: { workspaceId: f.workspaceId },
              status: "PENDING",
            },
          }),
        ).toBe(0);
      });
  },
);
