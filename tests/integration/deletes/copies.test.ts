import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { SyncError } from "../../../app/domain/sync";
import { databaseNow } from "../../../app/services/database-clock.server";
import {
  approveDeleteDirection,
  keepProduct,
  restoreHeldDeletes,
} from "../../../app/services/delete-flow.server";
import { pausePair, turnOffPair } from "../../../app/services/pair-controls.server";
import { rearmNow } from "../../../app/services/product-scheduler.server";
import { useSimulatedClock } from "../simulated-clock";
import type { Pair } from "../two-way-fixtures";
import { fake } from "../first-copy/fake-catalog";
import {
  Driver,
  MINUTE,
  copyOf,
  freshPair,
  linkOf,
  owner,
  switchOn,
  switches,
  untilCopied,
} from "../first-copy/harness";

/**
 * Package 7 wired to package 4 (WPAS-v2 5.2 b and e, 5.3 step 2, 5.5 stage 2, section 9),
 * end to end on the catalog fake: the switch-on approval, deletes of copies the app made,
 * Keep it and Restore recreating from the twin, the stray rule, the SKU guard's wait on a
 * twin that is being deleted, and Turn off before deleting copies.
 */
vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("../first-copy/fake-catalog");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
    budgetBelowHalf: () => false,
  };
});

const ON = { SYNC: true, INVENTORY: true, AUTOMATIC: true, DELETE: true };
const ownerB = (f: Pair) => ({ shop: f.b, userId: "202", role: "OWNER" as const });
const reload = (id: string) => prisma.productMapping.findUniqueOrThrow({ where: { id } });
const automationOf = (f: Pair) =>
  prisma.pairAutomation.findUniqueOrThrow({ where: { storePairId: f.pair.id } });
const copyJob = (linkId: string, round: number) =>
  prisma.syncJob.findUniqueOrThrow({ where: { idempotencyKey: `copy:${linkId}:${round}` } });
const stateIs = (id: string, state: string) => async () =>
  (await reload(id)).state === state;
/** Milliseconds from the database's now until `extra` after `at`. */
const until = async (at: Date, extra: number) =>
  at.getTime() + extra - (await databaseNow()).getTime();

describe.skipIf(!process.env.TEST_DATABASE_URL)("deletes of copies the app made", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches(ON);
    rearmNow();
  });
  afterEach(async () => {
    // Each read and write named its own store.
    expect(fake.crossed()).toEqual([]);
    fake.beforeCall = undefined;
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  describe("the switch-on approval (section 9)", () => {
    it("Start records the approval of deletes that reach the copy store, audited; a delete in the origin then deletes its copy, and one in the copy store holds", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a);
      const cap = fake.product(f.a);
      const { started } = await switchOn(d, { approveDeletes: true });
      expect(started!.deleteApproval).toBe("A_TO_B");
      await untilCopied(d);
      const automation = await automationOf(f);
      expect(automation.deleteAtoB).toMatchObject({ by: `${f.a}:101` });
      expect(automation.deleteBtoA).toBeNull();
      expect(
        await prisma.auditEvent.findFirstOrThrow({
          where: { workspaceId: f.workspaceId, action: "DELETE_DIRECTION_APPROVED" },
        }),
      ).toMatchObject({
        actor: `${f.a}:101`,
        details: {
          direction: "A_TO_B",
          during: "START",
          statement: `Deleting a product in ${f.a} (the origin) deletes it in ${f.b}.`,
        },
      });
      const hatCopy = (await copyOf(f, hat.id))!;
      const capCopy = (await copyOf(f, cap.id))!;
      const hatLink = await linkOf(f, hat.id);
      const capLink = await linkOf(f, cap.id);
      await fake.remove(f.a, hat.id);
      await fake.remove(f.b, capCopy.id);
      await d.run(
        15 * MINUTE,
        async () =>
          (await reload(hatLink.id)).state === "DELETED" &&
          (await reload(capLink.id)).state === "DELETE_HELD",
      );
      expect((await reload(hatLink.id)).state).toBe("DELETED");
      expect((await reload(capLink.id)).state).toBe("DELETE_HELD");
      expect(fake.get(f.b, hatCopy.id)).toBeUndefined();
      // Deletes that reach the origin were not approved: the origin keeps its product.
      expect(fake.get(f.a, cap.id)).toBeDefined();
      expect(fake.deletes()).toMatchObject([
        { shop: f.b, variables: { input: { id: hatCopy.id } } },
      ]);
    }, 120_000);

    it("Start without it approves nothing: a delete in the origin waits for Delete now", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a);
      const { started } = await switchOn(d);
      expect(started!.deleteApproval).toBeNull();
      await untilCopied(d);
      const automation = await automationOf(f);
      expect(automation.deleteAtoB).toBeNull();
      expect(automation.deleteBtoA).toBeNull();
      expect(
        await prisma.auditEvent.count({
          where: { workspaceId: f.workspaceId, action: "DELETE_DIRECTION_APPROVED" },
        }),
      ).toBe(0);
      const copy = (await copyOf(f, hat.id))!;
      const link = await linkOf(f, hat.id);
      await fake.remove(f.a, hat.id);
      await d.run(15 * MINUTE, stateIs(link.id, "DELETE_HELD"));
      expect((await reload(link.id)).state).toBe("DELETE_HELD");
      expect(fake.get(f.b, copy.id)).toBeDefined();
      expect(fake.deletes()).toEqual([]);
    }, 120_000);
  });

  describe("PRODUCT_COPY steps b and e (5.2)", () => {
    it("the origin deleted after its create landed with a lost response: the link adopts the copy, its intent APPLIED, and the delete flow deletes the copy under the approval", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a);
      fake.createFaults.push({ kind: "lostResponse" });
      await switchOn(d, { approveDeletes: true });
      await d.run(MINUTE, () => fake.creates().length > 0);
      const copy = fake.products(f.b)[0];
      await fake.remove(f.a, hat.id);
      const link = await linkOf(f, hat.id);
      await d.run(5 * MINUTE, stateIs(link.id, "DELETE_WAIT"));
      expect(await reload(link.id)).toMatchObject({
        state: "DELETE_WAIT",
        deletedSide: "A",
        sourceProductGid: hat.id,
        targetProductGid: copy.id,
      });
      expect(
        await prisma.writeIntent.findFirstOrThrow({
          where: { productMappingId: link.id, kind: "COPY" },
        }),
      ).toMatchObject({ status: "APPLIED" });
      expect(await prisma.skuClaim.count({ where: { productMappingId: link.id } })).toBe(0);
      // The run ends, and counts the copy that landed as copied.
      const run = await untilCopied(d);
      expect(run.counts).toMatchObject({ copied: 1, failed: 0 });
      await d.run(15 * MINUTE, stateIs(link.id, "DELETED"));
      expect(fake.get(f.b, copy.id)).toBeUndefined();
      expect(fake.creates()).toHaveLength(1);
      expect(fake.deletes()).toMatchObject([{ shop: f.b, variables: { input: { id: copy.id } } }]);
    }, 120_000);

    it("first copy with a lost response while a person deletes the copy: it is not re-created, and the delete waits for Delete now", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a);
      fake.createFaults.push({ kind: "lostResponse" });
      let deleted = false;
      fake.beforeCall = async (call) => {
        // The echo's NEW_PRODUCT attached the copy by its marker; the person deletes the
        // copy before step e looks for it.
        if (deleted || call.operation !== "SyncPilotProductByPairId" || call.shop !== f.b)
          return;
        const link = await linkOf(f, hat.id);
        if (!link.targetProductGid) return;
        deleted = true;
        await fake.remove(f.b, link.targetProductGid);
      };
      await switchOn(d, { approveDeletes: true });
      await d.run(10 * MINUTE, async () => {
        const row = await prisma.productMapping.findFirst({ where: { sourceProductGid: hat.id } });
        return row?.state === "DELETE_WAIT";
      });
      const link = await linkOf(f, hat.id);
      expect(deleted).toBe(true);
      expect(await reload(link.id)).toMatchObject({
        state: "DELETE_WAIT",
        deletedSide: "B",
      });
      // Deletes that reach the origin are not approved: it holds, and nothing is re-created.
      await d.run(20 * MINUTE, stateIs(link.id, "DELETE_HELD"));
      expect((await reload(link.id)).state).toBe("DELETE_HELD");
      expect(fake.creates()).toHaveLength(1);
      expect(fake.products(f.b)).toEqual([]);
      expect(fake.get(f.a, hat.id)).toBeDefined();
      expect(fake.deletes()).toEqual([]);
    }, 120_000);
  });

  describe("Keep it and Restore (5.5 stage 2)", () => {
    it("Keep it after a first copy, pressed 2 minutes into the grace with its copy in RETRY at the due time: both products present and no delete sent", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a);
      await switchOn(d, { approveDeletes: true });
      await untilCopied(d);
      await approveDeleteDirection(ownerB(f), { direction: "B_TO_A" });
      const link = await linkOf(f, hat.id);
      const first = (await copyOf(f, hat.id))!;
      await fake.remove(f.b, first.id);
      await d.run(MINUTE, stateIs(link.id, "DELETE_WAIT"));
      const { deleteDueAt } = await reload(link.id);
      await clock.advance(2 * MINUTE);
      // The store being restored is throttled for 9 minutes: the copy is in RETRY at the
      // due time.
      let throttled = false;
      fake.beforeCall = (call) => {
        if (throttled || call.shop !== f.b || call.operation !== "SyncPilotVariantsBySku") return;
        throttled = true;
        const error = new SyncError("THROTTLED", "Throttled", true);
        error.retryAfterMs = 9 * MINUTE;
        throw error;
      };
      await keepProduct(owner(f), { linkId: link.id });
      await d.run(await until(deleteDueAt!, 30_000), () => false);
      expect(throttled).toBe(true);
      expect((await copyJob(link.id, (await reload(link.id)).copyRound)).status).toBe(
        "RETRY",
      );
      expect(fake.deletes()).toEqual([]);
      await d.run(30 * MINUTE, stateIs(link.id, "ACTIVE"));
      const restored = await reload(link.id);
      expect(restored).toMatchObject({ state: "ACTIVE", sourceProductGid: hat.id, retiredGids: [first.id] });
      const second = (await copyOf(f, hat.id))!;
      expect(second.id).not.toBe(first.id);
      expect(restored.targetProductGid).toBe(second.id);
      expect(fake.get(f.a, hat.id)).toBeDefined();
      expect(fake.products(f.b)).toHaveLength(1);
      expect(fake.deletes()).toEqual([]);
      expect(
        await prisma.productArchive.findMany({ where: { productMappingId: link.id } }),
      ).toMatchObject([{ status: "KEPT" }]);
      // Long after the due time, still nothing is deleted.
      await d.run(15 * MINUTE, () => false);
      expect(fake.deletes()).toEqual([]);
      expect((await reload(link.id)).state).toBe("ACTIVE");
    }, 120_000);

    it("Keep it from B into A, with its copy deferred past the due time and then cancelled: re-armed from the twin's side, both products present and no delete sent", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hat = fake.product(f.a);
      await switchOn(d, { approveDeletes: true });
      await untilCopied(d);
      const link = await linkOf(f, hat.id);
      const copy = (await copyOf(f, hat.id))!;
      await fake.remove(f.a, hat.id);
      await d.run(MINUTE, stateIs(link.id, "DELETE_WAIT"));
      const { deleteDueAt } = await reload(link.id);
      await clock.advance(2 * MINUTE);
      await keepProduct(ownerB(f), { linkId: link.id });
      const kept = await reload(link.id);
      expect(kept).toMatchObject({ state: "QUEUED", sourceProductGid: null, targetProductGid: copy.id });
      // The copy waits behind other work until after the due time.
      const job = await copyJob(link.id, kept.copyRound);
      expect(job).toMatchObject({ payload: { fromSide: "B", reason: "KEEP_IT", trigger: "owner" } });
      await prisma.syncJob.update({
        where: { id: job.id },
        data: { availableAt: new Date(deleteDueAt!.getTime() + 2 * MINUTE) },
      });
      await d.run(await until(deleteDueAt!, MINUTE), () => false);
      expect(fake.deletes()).toEqual([]);
      expect((await reload(link.id)).state).toBe("QUEUED");
      // Then it is cancelled, as a scope change cancels pending work: re-arm brings it back
      // from the twin's side, not the origin's.
      await prisma.syncJob.update({ where: { id: job.id }, data: { status: "CANCELLED" } });
      rearmNow();
      await d.run(30 * MINUTE, stateIs(link.id, "ACTIVE"));
      const restored = await reload(link.id);
      expect(restored).toMatchObject({ state: "ACTIVE", targetProductGid: copy.id, retiredGids: [hat.id] });
      const back = fake.get(f.a, restored.sourceProductGid!)!;
      expect(back).toMatchObject({ marker: link.linkKey, title: copy.title });
      expect(fake.creates(f.a)).toHaveLength(1);
      expect(fake.get(f.b, copy.id)).toBeDefined();
      expect(fake.deletes()).toEqual([]);
    }, 120_000);

    it("Restore of a held bulk delete recreates every copy from the origin: both products present for each, and no delete sent", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      const hats = Array.from({ length: 6 }, () => fake.product(f.a));
      await switchOn(d, { approveDeletes: true });
      await untilCopied(d);
      await approveDeleteDirection(ownerB(f), { direction: "B_TO_A" });
      const before = new Map<string, string>();
      for (const hat of hats) before.set(hat.id, (await copyOf(f, hat.id))!.id);
      for (const id of before.values()) await fake.remove(f.b, id);
      await d.run(2 * MINUTE, async () => {
        const holds = (await automationOf(f)).holds as Record<string, { held?: boolean }>;
        return !!holds["PRODUCT_DELETES:B"]?.held;
      });
      const { restored } = await restoreHeldDeletes(owner(f), { side: "B" });
      expect(restored).toBe(6);
      await d.run(30 * MINUTE, async () => {
        const states = await Promise.all(hats.map(async (hat) => (await linkOf(f, hat.id)).state));
        return states.every((state) => state === "ACTIVE");
      });
      for (const hat of hats) {
        const link = await linkOf(f, hat.id);
        expect(link.state).toBe("ACTIVE");
        expect(fake.get(f.a, hat.id)).toBeDefined();
        const copy = (await copyOf(f, hat.id))!;
        expect(copy.id).not.toBe(before.get(hat.id));
        expect(link.targetProductGid).toBe(copy.id);
      }
      expect(fake.products(f.b)).toHaveLength(6);
      expect(fake.deletes()).toEqual([]);
    }, 120_000);
  });

  describe("the stray rule (5.3 step 2)", () => {
    async function abandonedWithStray(f: Pair, origin: { id: string; title: string }) {
      const link = await prisma.productMapping.create({
        data: {
          workspaceId: f.workspaceId,
          sourceShopDomain: f.a,
          sourceProductGid: origin.id,
          targetShopDomain: f.b,
          targetProductGid: null,
          linkKey: randomUUID(),
          state: "ABANDONED",
          originSide: "A",
        },
      });
      // A late create of the abandoned copy lands, carrying the link's marker.
      const stray = fake.product(f.b, { title: origin.title, marker: link.linkKey });
      await fake.deliverProduct(f.b, stray, "PRODUCTS_CREATE");
      return { link, stray };
    }

    it("the stray of an ABANDONED link whose origin exists enters the delete flow and becomes the link's copy; a link holding no GID on the other side still holds ORPHAN_MARKER", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      fake.product(f.a);
      await switchOn(d, { approveDeletes: true });
      await untilCopied(d);
      const origin = fake.product(f.a, { title: "Late" });
      const { link, stray } = await abandonedWithStray(f, origin);
      await d.run(MINUTE, stateIs(link.id, "DELETE_WAIT"));
      expect(await reload(link.id)).toMatchObject({
        state: "DELETE_WAIT",
        deletedSide: "A",
        sourceProductGid: origin.id,
        targetProductGid: stray.id,
      });
      await d.run(15 * MINUTE, stateIs(link.id, "ACTIVE"));
      const linked = await prisma.productMapping.findUniqueOrThrow({
        where: { id: link.id },
        include: { linkSides: true },
      });
      expect(linked.state).toBe("ACTIVE");
      expect(linked.linkSides).toHaveLength(2);
      expect(fake.get(f.b, stray.id)).toBeDefined();
      expect(fake.deletes()).toEqual([]);
      expect(
        await prisma.syncConflict.count({
          where: { workspaceId: f.workspaceId, code: "ORPHAN_MARKER" },
        }),
      ).toBe(0);
      // An abandoned link that holds nothing on the other side cannot take a stray.
      const lone = await prisma.productMapping.create({
        data: {
          workspaceId: f.workspaceId,
          sourceShopDomain: f.a,
          sourceProductGid: null,
          targetShopDomain: f.b,
          targetProductGid: "gid://shopify/Product/1",
          linkKey: randomUUID(),
          state: "ABANDONED",
          originSide: "B",
        },
      });
      const orphan = fake.product(f.b, { title: "Lone", marker: lone.linkKey });
      await fake.deliverProduct(f.b, orphan, "PRODUCTS_CREATE");
      await d.run(2 * MINUTE, async () =>
        !!(await prisma.syncConflict.count({
          where: { workspaceId: f.workspaceId, code: "ORPHAN_MARKER", resourceId: orphan.id },
        })),
      );
      expect(
        await prisma.syncConflict.findFirstOrThrow({
          where: { workspaceId: f.workspaceId, code: "ORPHAN_MARKER", resourceId: orphan.id },
        }),
      ).toMatchObject({ status: "OPEN" });
      expect((await reload(lone.id)).state).toBe("ABANDONED");
    }, 120_000);

    it("the stray of an ABANDONED link whose origin is gone is deleted as a twin, under the approval of the direction whose store loses it", async () => {
      const f = await freshPair();
      const d = new Driver(f, clock);
      fake.product(f.a);
      await switchOn(d, { approveDeletes: true });
      await untilCopied(d);
      const origin = fake.product(f.a, { title: "Gone" });
      await fake.remove(f.a, origin.id, false);
      const { link, stray } = await abandonedWithStray(f, origin);
      await d.run(15 * MINUTE, stateIs(link.id, "DELETED"));
      expect((await reload(link.id)).state).toBe("DELETED");
      expect(fake.get(f.b, stray.id)).toBeUndefined();
      expect(fake.deletes()).toMatchObject([{ shop: f.b, variables: { input: { id: stray.id } } }]);
    }, 120_000);
  });

  it("the SKU guard waits while a SKU sits on a twin in DELETE_WAIT: a product re-created by hand is copied once, after the delete", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const hat = fake.product(f.a);
    await switchOn(d, { approveDeletes: true });
    await untilCopied(d);
    const link = await linkOf(f, hat.id);
    const copy = (await copyOf(f, hat.id))!;
    const sku = hat.variants[0].sku!;
    await fake.remove(f.a, hat.id);
    await d.run(MINUTE, stateIs(link.id, "DELETE_WAIT"));
    // A person re-creates it by hand in A, with the same SKU, during the wait.
    const again = fake.product(f.a, { title: hat.title, variants: [{ sku }] });
    await fake.deliverProduct(f.a, again, "PRODUCTS_CREATE");
    await d.run(3 * MINUTE, () => false);
    expect(
      await prisma.syncJob.findFirstOrThrow({
        where: { workspaceId: f.workspaceId, operation: "NEW_PRODUCT", payload: { path: ["gid"], equals: again.id } },
      }),
    ).toMatchObject({ lastError: "SKU_DEFERRED" });
    expect(fake.creates()).toHaveLength(1);
    expect(fake.get(f.b, copy.id)).toBeDefined();
    // The twin is deleted at the due time; then the new product is copied, once.
    await d.run(20 * MINUTE, async () => fake.creates().length === 2 && (await reload(link.id)).state === "DELETED");
    expect((await reload(link.id)).state).toBe("DELETED");
    expect(fake.get(f.b, copy.id)).toBeUndefined();
    await d.run(5 * MINUTE, async () => (await linkOf(f, again.id)).state === "ACTIVE");
    expect(fake.products(f.b)).toHaveLength(1);
    expect(fake.products(f.b)[0].variants[0].sku).toBe(sku);
    expect(fake.creates()).toHaveLength(2);
  }, 120_000);

  it("Turn off, then delete copies: the origin is untouched, with an asynchronous copy finishing after Turn off", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const small = fake.product(f.a);
    const large = fake.product(f.a, { images: 21 });
    await switchOn(d, { approveDeletes: true });
    // The small copy lands; the large one is asynchronous and still running.
    await d.run(5 * MINUTE, async () =>
      (await linkOf(f, small.id)).state === "ACTIVE" &&
      fake.creates().some((call) => call.variables.synchronous === false),
    );
    expect(fake.operations.size).toBe(1);
    await pausePair(owner(f));
    await turnOffPair(owner(f));
    // The asynchronous create finishes after Turn off.
    for (const finish of fake.operations.values()) {
      const late = finish();
      await fake.deliverProduct(f.b, late, "PRODUCTS_CREATE");
    }
    fake.operations.clear();
    const creates = fake.creates().length;
    expect(fake.products(f.b)).toHaveLength(2);
    // A person removes the copies, as section 9 says to: after Turn off.
    for (const product of fake.products(f.b)) await fake.remove(f.b, product.id);
    await d.run(30 * MINUTE, () => false, 2 * MINUTE);
    expect(fake.get(f.a, small.id)).toBeDefined();
    expect(fake.get(f.a, large.id)).toBeDefined();
    expect(fake.products(f.b)).toEqual([]);
    expect(fake.deletes()).toEqual([]);
    expect(fake.creates()).toHaveLength(creates);
    const states = (
      await prisma.productMapping.findMany({ where: { workspaceId: f.workspaceId } })
    ).map((link) => link.state);
    expect(states.sort()).toEqual(["ABANDONED", "UNLINKED"]);
    expect(
      await prisma.productArchive.count({ where: { workspaceId: f.workspaceId } }),
    ).toBe(0);
  }, 120_000);
});
