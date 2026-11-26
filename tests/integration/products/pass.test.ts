import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import {
  resumeProduct,
  syncThisProduct,
} from "../../../app/services/product-actions.server";
import { passHooks } from "../../../app/services/product-pass.server";
import { runProductSchedulerOnce } from "../../../app/services/product-scheduler.server";
import { runWorkerOnce } from "../../../app/services/sync-engine.server";
import { delivery, drainIntake, syncingPair } from "../two-way-fixtures";
import { useSimulatedClock } from "../simulated-clock";
import { DELETE_MUTATIONS, fake } from "./fake-products";
import {
  overwrites,
  owner,
  passes,
  productPair,
  reload,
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

const reads = (shop: string, id: string) =>
  fake.calls.filter(
    (call) =>
      call.operation === "SyncPilotProductCore" &&
      call.shop === shop &&
      call.variables.id === id,
  ).length;

describe.skipIf(!process.env.TEST_DATABASE_URL)("product passes", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    // Each read and write used its own store, and nothing was ever deleted.
    expect(fake.crossed()).toEqual([]);
    expect(
      fake.calls.filter((call) => DELETE_MUTATIONS.has(call.operation)),
    ).toEqual([]);
    passHooks.effect = undefined;
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("one edit: one write, and nothing after the echo but one read of the echoing store", async () => {
    const f = await productPair();
    const { a, b } = await twins(f);
    await fake.edit(f.a, a.id, { title: "Winter hat" });
    await settle(clock);
    expect(fake.get(f.b, b.id)!.title).toBe("Winter hat");
    expect(fake.mutations()).toHaveLength(1);
    expect(reads(f.a, a.id)).toBe(1);
    // The pass that wrote B read it once; its echo read it once more and stopped.
    expect(reads(f.b, b.id)).toBe(2);
  });

  it("three sales: no write, and no read after the first", async () => {
    const f = await productPair();
    const { a } = await twins(f);
    for (let sale = 0; sale < 3; sale++) {
      await fake.sell(f.a, a.id);
      await settle(clock);
    }
    expect(fake.mutations()).toHaveLength(0);
    expect(reads(f.a, a.id)).toBe(1);
    expect(
      await prisma.webhookEvent.count({
        where: { shopDomain: f.a, outcome: "NO_CATALOG_CHANGE" },
      }),
    ).toBe(2);
  });

  it("both edit a title and the older side then sells: its older value wins, logged once as APPROXIMATE", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    await fake.edit(f.b, b.id, { title: "B title" }, false);
    await fake.edit(f.a, a.id, { title: "A title" }, false);
    // The sale moves B's updatedAt past A's edit.
    await fake.sell(f.b, b.id);
    await settle(clock);
    expect(fake.get(f.a, a.id)!.title).toBe("B title");
    expect(fake.get(f.b, b.id)!.title).toBe("B title");
    const logged = await overwrites(link.id);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      field: "title",
      status: "RESOLVED",
      resolution: "AUTO_NEWEST",
      sourceValue: "A title",
      targetValue: "B title",
      details: expect.objectContaining({
        clock: "APPROXIMATE",
        winner: "B",
        tie: false,
        landed: true,
      }),
    });
    expect(logged[0].resolvedAt).not.toBeNull();
  });

  it("a same-second tie goes to the origin store, and the log says tie", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    const at = fake.tick();
    await fake.edit(f.a, a.id, { title: "A title", updatedAt: at }, false);
    await fake.edit(f.b, b.id, { title: "B title", updatedAt: at });
    await settle(clock);
    expect(fake.get(f.b, b.id)!.title).toBe("A title");
    expect((await overwrites(link.id))[0].details).toMatchObject({
      winner: "A",
      tie: true,
    });
  });

  it("a person typing just after the app's write lands: the edit crosses", async () => {
    const f = await productPair();
    const { a, b } = await twins(f);
    passHooks.effect = async (point) => {
      if (point !== "mutation-returned") return;
      passHooks.effect = undefined;
      await fake.edit(f.b, b.id, { title: "Typed in B" });
    };
    await fake.edit(f.a, a.id, { title: "From A" });
    await settle(clock);
    expect(fake.get(f.a, a.id)!.title).toBe("Typed in B");
    expect(fake.get(f.b, b.id)!.title).toBe("Typed in B");
  });

  it("a lost response that landed, then a person's edit: carried, not overwritten", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    fake.fault("SyncPilotProductFields", "lostResponse");
    await fake.edit(f.a, a.id, { title: "From A" });
    await drainIntake();
    await clock.advance(6_000);
    await runProductSchedulerOnce();
    await runJobs();
    expect(fake.get(f.b, b.id)!.title).toBe("From A");
    const [intent] = await prisma.writeIntent.findMany({
      where: { productMappingId: link.id },
    });
    expect(intent.status).toBe("PENDING");
    await fake.edit(f.b, b.id, { title: "Person in B" });
    await settle(clock);
    expect(fake.get(f.a, a.id)!.title).toBe("Person in B");
    expect(fake.get(f.b, b.id)!.title).toBe("Person in B");
    expect(
      await prisma.writeIntent.findUniqueOrThrow({ where: { id: intent.id } }),
    ).toMatchObject({ status: "NOT_APPLIED" });
  });

  it("a lost write meets a person's edit: its intent closes, and the sent value typed later still crosses", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    fake.fault("SyncPilotProductFields", "lostRequest");
    await fake.edit(f.a, a.id, { title: "Sent" });
    await drainIntake();
    await clock.advance(6_000);
    await runProductSchedulerOnce();
    await runJobs();
    await fake.edit(f.b, b.id, { title: "Other" });
    await settle(clock);
    expect(fake.get(f.a, a.id)!.title).toBe("Other");
    const closed = await prisma.writeIntent.findFirstOrThrow({
      where: { productMappingId: link.id },
      orderBy: { startedAt: "asc" },
    });
    expect(closed.status).toBe("NOT_APPLIED");
    // Typed later, the value the lost write carried is a change like any other.
    await fake.edit(f.b, b.id, { title: "Sent" });
    await settle(clock);
    expect(fake.get(f.a, a.id)!.title).toBe("Sent");
  });

  it("a tag a person adds between the app's read and its tagsAdd crosses at the next pass", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    fake.before = async (call) => {
      if (call.operation !== "SyncPilotTagsAdd") return;
      fake.before = undefined;
      await fake.edit(f.b, b.id, { tags: [...fake.get(f.b, b.id)!.tags, "blue"] });
    };
    await fake.edit(f.a, a.id, { tags: ["red"] });
    await settle(clock);
    expect([...fake.get(f.a, a.id)!.tags].sort()).toEqual(["blue", "red"]);
    expect([...fake.get(f.b, b.id)!.tags].sort()).toEqual(["blue", "red"]);
    expect((await reload(link.id)).tagBase).toEqual(["blue", "red"]);
    // Tags are merged, never overwritten, so nothing is logged.
    expect(await overwrites(link.id)).toEqual([]);
  });

  it("splits a refused write into single fields once; the bad one is FIELD_REJECTED and skipped until a side changes it", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    fake.takenHandles.add("taken-handle");
    await fake.edit(f.a, a.id, { title: "New title", handle: "taken-handle" });
    await settle(clock);
    expect(fake.get(f.b, b.id)!.title).toBe("New title");
    expect(fake.get(f.b, b.id)!.handle).not.toBe("taken-handle");
    const rejected = await prisma.syncConflict.findMany({
      where: { resourceId: link.id, code: "FIELD_REJECTED" },
    });
    expect(rejected).toMatchObject([
      { status: "OPEN", field: "handle", sourceValue: "taken-handle" },
    ]);
    const tries = () =>
      fake
        .mutations("SyncPilotProductFields")
        .filter(
          (call) =>
            (call.variables.product as { handle?: string }).handle ===
            "taken-handle",
        ).length;
    expect(tries()).toBe(2);
    // Another edit: the refused handle is not sent again.
    await fake.edit(f.a, a.id, { vendor: "Other vendor" });
    await settle(clock);
    expect(fake.get(f.b, b.id)!.vendor).toBe("Other vendor");
    expect(tries()).toBe(2);
    // Once a side changes it, it is tried again and the row resolves.
    fake.takenHandles.clear();
    await fake.edit(f.a, a.id, { handle: "free-handle" });
    await settle(clock);
    expect(fake.get(f.b, b.id)!.handle).toBe("free-handle");
    expect(
      await prisma.syncConflict.findUniqueOrThrow({
        where: { id: rejected[0].id },
      }),
    ).toMatchObject({ status: "RESOLVED", resolution: "AUTO" });
  });

  it("a gone product enters the delete flow, proven by nodes, and no delete is sent", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    fake.stores.get(f.b)!.delete(b.id);
    await delivery(f.b, "PRODUCTS_DELETE", { resourceId: b.id });
    await settle(clock);
    // Package 7: it waits out the grace; with deletes off it then holds (tests/integration/deletes).
    expect(await reload(link.id)).toMatchObject({
      state: "DELETE_WAIT",
      deletedSide: "B",
      deleteGatesOpenAtSeen: false,
    });
    expect(
      fake.calls.filter((call) => call.operation === "SyncPilotProductExists"),
    ).toMatchObject([{ shop: f.b, variables: { ids: [b.id] } }]);
    // Edits to the twin are not synced while it waits.
    await fake.edit(f.a, a.id, { title: "Edited twin" });
    await settle(clock);
    expect(fake.mutations()).toHaveLength(0);
  });

  it("does not believe a read older than its own last write, three times 5 s apart, then accepts it", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    await prisma.linkSide.updateMany({
      where: { productMappingId: link.id, side: "A" },
      data: { lastWriteUpdatedAt: new Date(fake.time + 3_600_000) },
    });
    await fake.edit(f.a, a.id, { title: "Late" });
    await settle(clock);
    expect(reads(f.a, a.id)).toBe(4);
    expect(fake.get(f.b, b.id)!.title).toBe("Late");
    const [job] = await passes(link.id);
    expect(
      await prisma.syncAttempt.count({
        where: { jobId: job.id, errorCode: "STALE_READ" },
      }),
    ).toBe(3);
    // The accepted read is logged.
    expect(
      await prisma.auditEvent.findMany({
        where: { resourceId: link.id, action: "STALE_READ_ACCEPTED" },
      }),
    ).toMatchObject([{ shopDomain: f.a, details: { side: "A", tries: 3 } }]);
  });

  it("stops and requeues when another job moves the base mid-pass", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    fake.before = async (call) => {
      if (call.operation !== "SyncPilotProductCore" || call.shop !== f.b) return;
      fake.before = undefined;
      await prisma.linkSide.updateMany({
        where: { productMappingId: link.id, side: "B" },
        data: { baseVersion: { increment: 1 } },
      });
    };
    await fake.edit(f.a, a.id, { vendor: "Fenced" });
    await settle(clock);
    expect(fake.get(f.b, b.id)!.vendor).toBe("Fenced");
    const [job] = await passes(link.id);
    expect(
      await prisma.syncAttempt.count({
        where: { jobId: job.id, errorCode: "FENCED" },
      }),
    ).toBe(1);
    expect(fake.mutations()).toHaveLength(1);
  });

  it("holds a field that flips three times as LOOP_SUSPECTED, and Resume this product counts from then", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    const values = ["X", "Y", "X", "Y", "X"];
    for (const [i, title] of values.entries()) {
      await fake.edit(i % 2 ? f.b : f.a, i % 2 ? b.id : a.id, { title });
      await settle(clock);
    }
    expect(await reload(link.id)).toMatchObject({
      state: "HELD",
      holdReason: "LOOP_SUSPECTED",
    });
    expect(fake.mutations()).toHaveLength(4);
    expect(
      await prisma.syncConflict.count({
        where: { resourceId: link.id, code: "LOOP_SUSPECTED", status: "OPEN" },
      }),
    ).toBe(1);
    // An owner of another workspace cannot see it, let alone resume it.
    const stranger = await syncingPair("ON");
    await expect(
      resumeProduct(
        { shop: stranger.a, userId: "101", role: "OWNER" },
        { linkId: link.id },
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(await reload(link.id)).toMatchObject({
      state: "HELD",
      holdReason: "LOOP_SUSPECTED",
    });
    await resumeProduct(owner(f), { linkId: link.id });
    await settle(clock);
    expect((await reload(link.id)).state).toBe("ACTIVE");
    expect(fake.get(f.b, b.id)!.title).toBe("X");
  });

  it("while watching only: stops before the mutation, logs WOULD_WRITE once, and moves no base", async () => {
    const f = await productPair({ status: "OBSERVING" });
    const { a, link } = await twins(f);
    const before = await reload(link.id);
    await fake.edit(f.a, a.id, { title: "Watched" });
    await settle(clock);
    expect(fake.mutations()).toHaveLength(0);
    const [job] = await passes(link.id);
    expect(job.status).toBe("SUCCEEDED");
    const attempts = await prisma.syncAttempt.findMany({
      where: { jobId: job.id, errorCode: "WOULD_WRITE" },
    });
    expect(attempts).toHaveLength(1);
    expect(attempts[0].details).toMatchObject({
      wouldWrite: {
        reason: "WOULD_WRITE",
        mutations: [{ side: "B", fields: { title: "Watched" } }],
      },
    });
    const after = await reload(link.id);
    expect(after.linkSides.map((side) => side.base)).toEqual(
      before.linkSides.map((side) => side.base),
    );
    expect(await prisma.writeIntent.count({ where: { productMappingId: link.id } })).toBe(0);
  });

  it("a pass stopped at a closed switch reschedules on its backoff and logs WOULD_WRITE once", async () => {
    const f = await productPair();
    const { a, link } = await twins(f);
    fake.before = (call) => {
      if (call.operation === "SyncPilotProductCore")
        vi.stubEnv("SYNC_WRITE_ENABLED", "false");
    };
    await fake.edit(f.a, a.id, { title: "Waits" });
    await drainIntake();
    await clock.advance(6_000);
    await runProductSchedulerOnce();
    await runJobs();
    const [job] = await passes(link.id);
    const first = await prisma.syncJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(first.status).toBe("PENDING");
    vi.stubEnv("SYNC_WRITE_ENABLED", "true");
    await clock.advance(61_000);
    await runJobs();
    const second = await prisma.syncJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(second.status).toBe("PENDING");
    // 60 s after the first stop, then 120 s after the second: 61 + 120 s apart.
    expect(
      second.availableAt.getTime() - first.availableAt.getTime(),
    ).toBeGreaterThan(110_000);
    expect(
      await prisma.syncAttempt.count({
        where: { jobId: job.id, errorCode: "WOULD_WRITE" },
      }),
    ).toBe(1);
    expect(fake.mutations()).toHaveLength(0);
  });

  it("on a normalising store, the copy's stored form is its base and the origin is never rewritten", async () => {
    const f = await productPair();
    const pairs = [await twins(f), await twins(f), await twins(f)];
    fake.normalising.add(f.b);
    for (const { a } of pairs)
      await fake.edit(f.a, a.id, { descriptionHtml: "  <p>Soft</p>  " });
    await settle(clock);
    for (const { a, b } of pairs) {
      expect(fake.get(f.b, b.id)!.descriptionHtml).toBe("<p>Soft</p>");
      expect(fake.get(f.a, a.id)!.descriptionHtml).toBe("  <p>Soft</p>  ");
    }
    expect(fake.mutations().filter((call) => call.shop === f.a)).toEqual([]);
  });

  it("a category removal is never sent: it shows as a field that could not be written, and the older category never wins it back", async () => {
    const f = await productPair();
    const c = (n: number) => `gid://shopify/TaxonomyCategory/c${n}`;
    const { a, b, link } = await twins(f, { categoryId: c(1) });
    await fake.edit(f.b, b.id, { categoryId: c(2) }, false);
    await fake.edit(f.a, a.id, { categoryId: null });
    await settle(clock);
    expect(fake.get(f.a, a.id)!.categoryId).toBeNull();
    expect(fake.get(f.b, b.id)!.categoryId).toBe(c(2));
    const rejected = await prisma.syncConflict.findMany({
      where: { resourceId: link.id, code: "FIELD_REJECTED" },
    });
    expect(rejected).toMatchObject([
      {
        status: "OPEN",
        field: "categoryId",
        targetValue: c(2),
        details: { side: "B" },
      },
    ]);
    // A later edit in A crosses and moves B's updatedAt; B's echo reads only B, and B's
    // older category is not written over A's removal.
    const readsOfA = reads(f.a, a.id);
    await fake.edit(f.a, a.id, { title: "Renamed in A" });
    await settle(clock);
    expect(fake.get(f.b, b.id)!.title).toBe("Renamed in A");
    expect(reads(f.a, a.id)).toBe(readsOfA + 1);
    expect(fake.get(f.a, a.id)!.categoryId).toBeNull();
    expect(fake.get(f.b, b.id)!.categoryId).toBe(c(2));
    expect(await overwrites(link.id)).toEqual([]);
    expect(
      await prisma.syncConflict.count({
        where: { resourceId: link.id, code: "FIELD_REJECTED" },
      }),
    ).toBe(1);
    // Once a side changes it, the decision is made again and the row resolves.
    await fake.edit(f.b, b.id, { categoryId: c(3) });
    await settle(clock);
    expect(fake.get(f.a, a.id)!.categoryId).toBe(c(3));
    expect(
      await prisma.syncConflict.findUniqueOrThrow({
        where: { id: rejected[0].id },
      }),
    ).toMatchObject({ status: "RESOLVED", resolution: "AUTO" });
  });

  it("a refused value of a field both stores changed is never written back the other way", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    fake.takenHandles.add("taken-handle");
    await fake.edit(f.b, b.id, { handle: "older-in-b" }, false);
    await fake.edit(f.a, a.id, { handle: "taken-handle", vendor: "From A" });
    await settle(clock);
    expect(fake.get(f.b, b.id)).toMatchObject({
      vendor: "From A",
      handle: "older-in-b",
    });
    // The vendor write moved B's updatedAt past A's edit. A pass that reads both
    // stores leaves the refused field alone until one of its values changes.
    await syncThisProduct(owner(f), { linkId: link.id });
    await settle(clock);
    expect(fake.get(f.a, a.id)!.handle).toBe("taken-handle");
    expect(fake.get(f.b, b.id)!.handle).toBe("older-in-b");
    expect(
      (await overwrites(link.id)).filter(
        (row) => (row.details as { landed?: unknown }).landed === true,
      ),
    ).toEqual([]);
  });

  it("SEO goes as one object: the sub-field nobody changed keeps the target's own value", async () => {
    const f = await productPair();
    const { a, b } = await twins(f, {
      seoTitle: "Title",
      seoDescription: "Description",
    });
    await fake.edit(f.a, a.id, { seoTitle: "New title" });
    await settle(clock);
    expect(fake.get(f.b, b.id)).toMatchObject({
      seoTitle: "New title",
      seoDescription: "Description",
    });
    expect(
      fake.mutations("SyncPilotProductFields")[0].variables.product,
    ).toMatchObject({ seo: { title: "New title", description: "Description" } });
  });

  it("splits a refused write once: each overwrite logged once, its guard units reserved once, the lease renewed between parts", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    fake.takenHandles.add("taken-handle");
    await fake.edit(f.b, b.id, { title: "Older in B" }, false);
    await fake.edit(f.a, a.id, {
      title: "Newer in A",
      handle: "taken-handle",
      vendor: "New vendor",
    });
    // Each write takes 50 s: the four of them outlast a 120 s lease unless it is renewed.
    fake.before = async (call) => {
      if (call.operation === "SyncPilotProductFields")
        await clock.advance(50_000);
    };
    await settle(clock);
    fake.before = undefined;
    expect(fake.get(f.b, b.id)).toMatchObject({
      title: "Newer in A",
      vendor: "New vendor",
    });
    expect(fake.get(f.b, b.id)!.handle).not.toBe("taken-handle");
    expect(fake.mutations("SyncPilotProductFields")).toHaveLength(4);
    const logged = await overwrites(link.id);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      field: "title",
      details: expect.objectContaining({ winner: "A", landed: true }),
    });
    const units = await prisma.guardCounter.groupBy({
      by: ["kind"],
      where: { workspaceId: f.workspaceId, side: "A" },
      _sum: { count: true },
    });
    expect(
      Object.fromEntries(units.map((row) => [row.kind, row._sum.count])),
    ).toEqual({ CHANGED_FIELDS: 1, AUTO_OVERWRITES: 1 });
    // One attempt did it all: no lease lapsed between the parts.
    const [job] = await passes(link.id);
    expect(await prisma.syncAttempt.count({ where: { jobId: job.id } })).toBe(1);
  });

  it("a pass whose lease lapsed changes and sends nothing; the pass that takes it over writes once", async () => {
    const f = await productPair();
    const { a, b, link } = await twins(f);
    await fake.edit(f.a, a.id, { title: "After the lapse" });
    await drainIntake();
    await clock.advance(6_000);
    await runProductSchedulerOnce();
    passHooks.effect = async (point) => {
      if (point !== "before-intent") return;
      passHooks.effect = undefined;
      const now = await databaseNow();
      await prisma.syncJob.updateMany({
        where: { linkId: link.id, status: "RUNNING" },
        data: { leaseUntil: new Date(now.getTime() - 1_000) },
      });
    };
    await runWorkerOnce("lapsing-worker");
    expect(fake.mutations()).toEqual([]);
    expect(
      await prisma.writeIntent.count({ where: { productMappingId: link.id } }),
    ).toBe(0);
    await settle(clock);
    expect(fake.get(f.b, b.id)!.title).toBe("After the lapse");
    expect(fake.mutations()).toHaveLength(1);
  });

  it("while watching only, every mutation the pass would send is recorded, in one entry", async () => {
    const f = await productPair({ status: "OBSERVING" });
    const { a, b, link } = await twins(f);
    await fake.edit(f.b, b.id, { vendor: "From B" }, false);
    await fake.edit(f.a, a.id, { title: "From A", tags: ["red"] });
    await settle(clock);
    expect(fake.mutations()).toHaveLength(0);
    const [job] = await passes(link.id);
    const attempts = await prisma.syncAttempt.findMany({
      where: { jobId: job.id, errorCode: "WOULD_WRITE" },
    });
    expect(attempts).toHaveLength(1);
    expect(
      (attempts[0].details as { wouldWrite: { mutations: unknown[] } })
        .wouldWrite.mutations,
    ).toEqual([
      { side: "A", fields: { vendor: "From B" } },
      { side: "B", fields: { title: "From A" } },
      { side: "B", tagsAdd: ["red"] },
    ]);
  });

  it("a person's edit to another field during the app's write is still found by the changed sweep", async () => {
    const f = await productPair();
    const { a, b } = await twins(f);
    fake.echo = false;
    fake.before = async (call) => {
      if (call.operation !== "SyncPilotProductFields" || call.shop !== f.b)
        return;
      fake.before = undefined;
      // Typed in B between the app's read of B and its write; no delivery arrives.
      await fake.edit(f.b, b.id, { vendor: "Typed in B" }, false);
    };
    await fake.edit(f.a, a.id, { title: "From A" });
    await settle(clock);
    expect(fake.get(f.b, b.id)!.title).toBe("From A");
    expect(fake.get(f.a, a.id)!.vendor).toBe("Acme");
    // The sweeps run: B's updatedAt is not the one its last read saw.
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: { sweepState: {} },
    });
    await settle(clock);
    expect(fake.get(f.a, a.id)!.vendor).toBe("Typed in B");
  });
});
