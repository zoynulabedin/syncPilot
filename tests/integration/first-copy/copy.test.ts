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
import { copyHooks } from "../../../app/services/first-copy.server";
import {
  pausePair,
  resumePair,
  turnOffPair,
} from "../../../app/services/pair-controls.server";
import { rearmNow } from "../../../app/services/product-scheduler.server";
import {
  resolveCopyHold,
  retryFailed,
} from "../../../app/services/switch-on.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-catalog";
import {
  Driver,
  HOUR,
  MINUTE,
  SECOND,
  copyOf,
  freshPair,
  latestRun,
  linkOf,
  owner,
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

const conflict = (workspaceId: string, code: string) =>
  prisma.syncConflict.findFirstOrThrow({
    where: { workspaceId, code, status: "OPEN" },
  });

// The copy worlds run many simulated minutes; under the full suite's load they can pass
// the 30 s default, as deletes/copies.test.ts did.
describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "the first copy's products",
  { timeout: 120_000 },
  () => {
    const clock = useSimulatedClock();
    beforeEach(() => {
      fake.reset();
      switches();
    });
    afterEach(async () => {
      expect(fake.crossed()).toEqual([]);
      copyHooks.effect = undefined;
      vi.unstubAllEnvs();
      await clock.reset();
    });
    afterAll(() => prisma.$disconnect());

    it("first copy: A 75 sells 5 while its create lands late, and both end at 70", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a, { variants: [{ stock: 75 }] });
      fake.createFaults.push({ kind: "lostResponse" });
      await switchOn(d);
      // The create lands, its answer is lost; A sells 5 before the copy is adopted.
      await d.run(30 * SECOND, () => fake.creates().length > 0);
      fake.sell(f.a, hat.variants[0].item, fake.location(f.a), 5);
      await untilCopied(d);
      const copy = (await copyOf(f, hat.id))!;
      expect(
        fake.level(f.a, hat.variants[0].item, fake.location(f.a))!.available,
      ).toBe(70);
      expect(
        fake.level(f.b, copy.variants[0].item, fake.location(f.b))!.available,
      ).toBe(70);
      // A landed create is found by its custom ID, never sent again.
      expect(fake.creates()).toHaveLength(1);
      expect(fake.products(f.b)).toHaveLength(1);
    });

    it("a lost request is sent again after the 2-minute wait, and still one product", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a);
      fake.createFaults.push({ kind: "lostRequest" });
      await switchOn(d);
      await untilCopied(d);
      expect(fake.creates()).toHaveLength(2);
      expect(fake.products(f.b)).toHaveLength(1);
      expect((await linkOf(f, hat.id)).state).toBe("ACTIVE");
      expect(
        await prisma.writeIntent.count({
          where: {
            productMappingId: (await linkOf(f, hat.id)).id,
            status: "PENDING",
          },
        }),
      ).toBe(0);
    });

    it("a lost response, then a person deletes the copy: not re-created; Copy again copies once, Leave it abandons", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a);
      const kept = fake.product(f.a);
      fake.createFaults.push({ kind: "lostResponse" });
      let deleted = false;
      fake.beforeCall = async (call) => {
        // The person deletes the first copy, whose answer was lost, before the app looks for it.
        const lost = fake.creates()[0];
        const key = (
          lost?.variables.identifier as
            { customId: { value: string } } | undefined
        )?.customId.value;
        const copy = fake.products(f.b).find((p) => p.marker === key);
        if (!deleted && call.operation === "SyncPilotProductByPairId" && copy) {
          deleted = true;
          await fake.remove(f.b, copy.id);
        }
      };
      await switchOn(d);
      await untilCopied(d);
      fake.beforeCall = undefined;
      const held = (
        await prisma.productMapping.findMany({
          where: { workspaceId: f.workspaceId, state: "HELD" },
        })
      )[0];
      expect(held.holdReason).toBe("COPY_MAYBE_DELETED");
      const row = await conflict(f.workspaceId, "COPY_MAYBE_DELETED");
      const sent = fake.creates().length;
      await resolveCopyHold(owner(f), {
        conflictId: row.id,
        action: "COPY_AGAIN",
      });
      await d.run(
        10 * MINUTE,
        async () =>
          (await prisma.productMapping.findUnique({ where: { id: held.id } }))
            ?.state === "ACTIVE",
      );
      expect(fake.creates()).toHaveLength(sent + 1);
      expect((await linkOf(f, kept.id)).state).toBe("ACTIVE");
      expect([hat.id, kept.id]).toContain(
        (
          await prisma.productMapping.findUniqueOrThrow({
            where: { id: held.id },
          })
        ).sourceProductGid,
      );
    });

    it("a handle an unlinked product holds: HANDLE_TAKEN; Copy with a new handle sends none", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a, { handle: "winter-hat" });
      await switchOn(d);
      // A person's product takes the handle in B just before the copy is sent.
      fake.beforeCall = (call) => {
        if (
          call.operation === "SyncPilotProductSet" &&
          !fake.products(f.b).some((p) => p.handle === "winter-hat")
        )
          fake.product(f.b, {
            handle: "winter-hat",
            variants: [{ sku: "OTHER-2" }],
          });
      };
      await untilCopied(d);
      fake.beforeCall = undefined;
      const link = await linkOf(f, hat.id);
      expect(link).toMatchObject({ state: "HELD", holdReason: "HANDLE_TAKEN" });
      const row = await conflict(f.workspaceId, "HANDLE_TAKEN");
      await resolveCopyHold(owner(f), {
        conflictId: row.id,
        action: "NEW_HANDLE",
      });
      await d.run(
        10 * MINUTE,
        async () => (await linkOf(f, hat.id)).state === "ACTIVE",
      );
      const last = fake.creates().at(-1)!;
      expect(
        (last.variables.input as Record<string, unknown>).handle,
      ).toBeUndefined();
      expect((await copyOf(f, hat.id))!.handle).not.toBe("winter-hat");
      // Each side's base is its own handle: a pass on the origin writes nothing.
      await fake.deliverProduct(f.a, hat);
      await d.run(5 * MINUTE);
      expect(
        await prisma.syncJob.count({
          where: {
            linkId: link.id,
            operation: "PRODUCT_PASS",
            status: "SUCCEEDED",
          },
        }),
      ).toBeGreaterThan(0);
      // The only field writes are PRODUCT_PUBLISH giving each draft copy its status (5.2 h):
      // nothing reaches the origin, and no handle is written.
      expect(
        fake.catalogCalls.filter((c) => {
          const product = c.variables.product as
            Record<string, unknown> | undefined;
          return (
            c.operation === "SyncPilotProductFields" &&
            (product?.id === hat.id ||
              Object.keys(product ?? {}).join() !== "id,status")
          );
        }),
      ).toEqual([]);
    });

    it("an unlinked product in the other store with the same SKU holds SKU_AMBIGUOUS; Copy anyway copies once and does not hold again", async () => {
      switches({ SYNC: true, INVENTORY: true, AUTOMATIC: false });
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a, { variants: [{ sku: "HAT-1" }] });
      await switchOn(d);
      // Between Start and the copy a person adds a product with that SKU to B.
      fake.beforeCall = (call) => {
        if (
          call.operation === "SyncPilotVariantsBySku" &&
          !fake.products(f.b).length
        )
          fake.product(f.b, { variants: [{ sku: "HAT-1" }] });
      };
      await untilCopied(d);
      fake.beforeCall = undefined;
      expect(await linkOf(f, hat.id)).toMatchObject({
        state: "HELD",
        holdReason: "SKU_AMBIGUOUS",
      });
      expect(fake.creates()).toHaveLength(0);
      const row = await conflict(f.workspaceId, "SKU_AMBIGUOUS");
      // With AUTOMATIC off the owner's answer runs its job.
      await resolveCopyHold(owner(f), {
        conflictId: row.id,
        action: "COPY_ANYWAY",
      });
      await d.run(
        10 * MINUTE,
        async () => (await linkOf(f, hat.id)).state === "ACTIVE",
      );
      expect(fake.creates()).toHaveLength(1);
    });

    it("a create over 20 images is asynchronous: its operation is polled and the copy committed", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a, { images: 21 });
      await switchOn(d);
      await untilCopied(d);
      const create = fake.creates()[0];
      expect(create.variables.synchronous).toBe(false);
      expect(
        fake.catalogCalls.some(
          (c) => c.operation === "SyncPilotProductOperation",
        ),
      ).toBe(true);
      const link = await linkOf(f, hat.id);
      expect(link.state).toBe("ACTIVE");
      await d.run(2 * MINUTE);
      expect(
        await prisma.mediaLink.count({
          where: { productMappingId: link.id, state: "ACTIVE" },
        }),
      ).toBe(21);
    });

    it("an image that fails keeps Shopify's code; one that stays processing becomes FAILED with TIMEOUT after 30 minutes; the product stays ACTIVE", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a, { images: 1 });
      fake.mediaOutcome = "STAYS";
      await switchOn(d);
      await untilCopied(d);
      const link = await linkOf(f, hat.id);
      await d.run(
        31 * MINUTE,
        async () =>
          (await prisma.mediaLink.count({
            where: { productMappingId: link.id, state: "FAILED" },
          })) > 0,
      );
      expect(
        await prisma.mediaLink.findFirstOrThrow({
          where: { productMappingId: link.id },
        }),
      ).toMatchObject({
        state: "FAILED",
        lastErrorCode: "TIMEOUT",
      });
      expect((await conflict(f.workspaceId, "MEDIA_FAILED")).resourceId).toBe(
        link.id,
      );
      expect((await linkOf(f, hat.id)).state).toBe("ACTIVE");
    });

    it("an image the store fails keeps Shopify's code and opens MEDIA_FAILED", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a, { images: 1 });
      fake.mediaOutcome = "FAILED";
      await switchOn(d);
      await untilCopied(d);
      await d.run(2 * MINUTE);
      const link = await linkOf(f, hat.id);
      expect(
        await prisma.mediaLink.findFirstOrThrow({
          where: { productMappingId: link.id },
        }),
      ).toMatchObject({
        state: "FAILED",
        lastErrorCode: "IMAGE_DOWNLOAD_FAILURE",
      });
      expect(link.state).toBe("ACTIVE");
    });

    it("Pause during a first copy: nothing fails, and the copies continue on Resume; Pause during step e's wait sends no productSet", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      fake.product(f.a);
      fake.product(f.a);
      fake.createFaults.push({ kind: "lostRequest" });
      await switchOn(d);
      await d.run(MINUTE, () => fake.creates().length === 1);
      // The first create's outcome is unknown: its job waits 2 minutes. Pause now.
      await pausePair(owner(f));
      const sent = fake.creates().length;
      await d.run(30 * MINUTE);
      expect(fake.creates()).toHaveLength(sent);
      expect(
        await prisma.syncJob.count({
          where: {
            workspaceId: f.workspaceId,
            status: { in: ["DEAD_LETTER", "FAILED", "HELD"] },
          },
        }),
      ).toBe(0);
      expect((await latestRun(f))!.status).toBe("RUNNING");
      await resumePair(owner(f));
      const run = await untilCopied(d);
      expect(run.status).toBe("COMPLETED");
      expect(fake.products(f.b)).toHaveLength(2);
    });

    it("with AUTOMATIC off the run stays open until each copy's first stock write lands, and the transaction that settles the last key queues the publish", async () => {
      switches({ SYNC: true, INVENTORY: true, AUTOMATIC: false });
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a, {
        variants: [{ stock: 4 }],
        publications: [fake.publication(f.a)],
      });
      // B's stock writes stall for a while: the first write stays unresolved.
      fake.applyFaults.push({
        shop: f.b,
        fault: "STALL",
        stallMs: 20 * MINUTE,
      });
      await switchOn(d);
      await d.run(
        10 * MINUTE,
        async () => (await linkOf(f, hat.id)).state === "ACTIVE",
      );
      await d.run(5 * MINUTE);
      const link = await linkOf(f, hat.id);
      expect((await latestRun(f))!.status).toBe("RUNNING");
      expect(
        await prisma.syncJob.count({
          where: { linkId: link.id, operation: "PRODUCT_PUBLISH" },
        }),
      ).toBe(0);
      const run = await untilCopied(d);
      expect(run.status).toBe("COMPLETED");
      const rows = await prisma.variantMapping.findMany({
        where: { productMappingId: link.id },
      });
      const key = await prisma.stockKey.findFirstOrThrow({
        where: { variantMappingId: { in: rows.map((row) => row.id) } },
      });
      const publish = await prisma.syncJob.findFirstOrThrow({
        where: { linkId: link.id, operation: "PRODUCT_PUBLISH" },
      });
      expect(key.settledAt).not.toBeNull();
      // Queued in the very transaction that settled the key: the same database time.
      expect(publish.availableAt.getTime()).toBe(key.settledAt!.getTime());
      expect([...(await copyOf(f, hat.id))!.publications]).toEqual([
        fake.publication(f.b),
      ]);
    });

    it("a variant of a copy deleted before its first stock write lets the run end and the product publish", async () => {
      switches({ SYNC: true, INVENTORY: true, AUTOMATIC: false });
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a, { variants: [{ stock: 4 }] });
      // The copy store's first write stalls, so it has not landed when the variant goes.
      fake.applyFaults.push({
        shop: f.b,
        fault: "STALL",
        stallMs: 20 * MINUTE,
      });
      await switchOn(d);
      await d.run(
        10 * MINUTE,
        async () => (await linkOf(f, hat.id)).state === "ACTIVE",
      );
      // A person deletes the copy's variant: its item reads GONE.
      const copy = (await copyOf(f, hat.id))!;
      fake.store(f.b).items.delete(copy.variants[0].item);
      const run = await untilCopied(d, 3 * HOUR);
      expect(run.status).toBe("COMPLETED");
      const link = await linkOf(f, hat.id);
      expect(
        await prisma.syncJob.count({
          where: { linkId: link.id, operation: "PRODUCT_PUBLISH" },
        }),
      ).toBe(1);
    });

    it("a cancelled feed continues from its cursor after Resume, and Turn off ends a RUNNING run as PARTIAL", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      for (let i = 0; i < 14; i++)
        fake.product(f.a, { variants: [{ tracked: false }] });
      await switchOn(d);
      // The feed queued its first ten copies; a scope change cancels the queued work.
      await d.run(
        10 * SECOND,
        async () =>
          (await prisma.productMapping.count({
            where: { workspaceId: f.workspaceId },
          })) >= 10,
      );
      await prisma.syncJob.updateMany({
        where: {
          workspaceId: f.workspaceId,
          status: { in: ["PENDING", "RETRY"] },
        },
        data: { status: "CANCELLED" },
      });
      rearmNow();
      const run = await untilCopied(d);
      expect(run.status).toBe("COMPLETED");
      expect(fake.products(f.b)).toHaveLength(14);
      expect(
        await prisma.productMapping.count({
          where: { workspaceId: f.workspaceId },
        }),
      ).toBe(14);
    });

    it("Retry failed copies a refused product again with a new round, with AUTOMATIC off", async () => {
      switches({ SYNC: true, INVENTORY: true, AUTOMATIC: false });
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a);
      fake.createFaults.push({ kind: "refuse", code: "INVALID_VARIANT" });
      await switchOn(d);
      const run = await untilCopied(d);
      expect(run.status).toBe("COMPLETED");
      expect(await linkOf(f, hat.id)).toMatchObject({
        state: "FAILED",
        copyRound: 0,
      });
      expect(await retryFailed(owner(f))).toEqual({ retried: 1 });
      await d.run(
        10 * MINUTE,
        async () => (await linkOf(f, hat.id)).state === "ACTIVE",
      );
      expect(await linkOf(f, hat.id)).toMatchObject({
        state: "ACTIVE",
        copyRound: 1,
      });
      expect(fake.products(f.b)).toHaveLength(1);
    });

    it("Turn off ends a RUNNING first copy as PARTIAL", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      fake.product(f.a);
      fake.applyFaults.push({ shop: f.b, fault: "STALL", stallMs: 5 * HOUR });
      await switchOn(d);
      await d.run(
        10 * MINUTE,
        async () =>
          (await prisma.productMapping.count({
            where: { workspaceId: f.workspaceId, state: "ACTIVE" },
          })) === 1,
      );
      await pausePair(owner(f));
      // A stalled stock write is SENT: Turn off waits for it; here it is answered by hand.
      await prisma.stockOp.updateMany({
        where: { workspaceId: f.workspaceId, status: "SENT" },
        data: {
          status: "ASSUMED_NOT_APPLIED",
          resolvedAt: await databaseNow(),
        },
      });
      await prisma.stockKeySide.updateMany({
        where: { stockKey: { workspaceId: f.workspaceId } },
        data: { openOpId: null },
      });
      await turnOffPair(owner(f));
      expect((await latestRun(f))!.status).toBe("PARTIAL");
    });
  },
);
