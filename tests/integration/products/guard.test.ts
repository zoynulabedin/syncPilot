import type { Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { queueJob } from "../../../app/services/sync-engine.server";
import {
  letGuardThrough,
  undoGuardHold,
} from "../../../app/services/product-actions.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-products";
import {
  overwrites,
  owner,
  passes,
  productPair,
  reload,
  settle,
  switches,
  twins,
} from "./harness";
import { syncingPair, type Pair } from "../two-way-fixtures";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-products");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
  };
});

/** The owner may lower a kind's limit; these tests do, so a few links trip it. */
async function limit(f: Pair, guard: Record<string, number>) {
  await prisma.pairAutomation.update({
    where: { id: f.automation!.id },
    data: { limits: { guard } },
  });
}
const holds = async (f: Pair) =>
  (
    await prisma.pairAutomation.findUniqueOrThrow({
      where: { id: f.automation!.id },
    })
  ).holds as Record<string, { held: boolean; count?: number }>;

describe.skipIf(!process.env.TEST_DATABASE_URL)("the product guard", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    expect(fake.crossed()).toEqual([]);
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("holds products with changed fields from one side over the limit, and Let these through gives every held link a pass", async () => {
    const f = await productPair();
    await limit(f, { CHANGED_FIELDS: 3 });
    const links: Awaited<ReturnType<typeof twins>>[] = [];
    for (let i = 0; i < 5; i++) links.push(await twins(f));
    for (const { a } of links)
      await fake.edit(f.a, a.id, { title: "Bulk edit" });
    await settle(clock);
    const crossed = () =>
      links.filter(({ b }) => fake.get(f.b, b.id)!.title === "Bulk edit")
        .length;
    expect(crossed()).toBe(3);
    expect((await holds(f))["CHANGED_FIELDS:A"]).toMatchObject({
      held: true,
      count: 5,
      limit: 3,
      links: expect.arrayContaining(
        links
          .filter(({ b }) => fake.get(f.b, b.id)!.title !== "Bulk edit")
          .map(({ link }) => link.id),
      ),
    });
    // An owner of another workspace acts only on their own pair, where nothing is held.
    const stranger = await syncingPair("ON");
    await expect(
      letGuardThrough(
        { shop: stranger.a, userId: "101", role: "OWNER" },
        { kind: "CHANGED_FIELDS", side: "A" },
      ),
    ).rejects.toMatchObject({ code: "NOT_HELD" });
    expect(
      await prisma.auditEvent.count({
        where: { workspaceId: f.workspaceId, action: "GUARD_HOLD" },
      }),
    ).toBe(1);
    // A change from the other side is another direction, and still flows.
    await fake.edit(f.b, links[0].b.id, { vendor: "From B" });
    await settle(clock);
    expect(fake.get(f.a, links[0].a.id)!.vendor).toBe("From B");
    const { links: released } = await letGuardThrough(owner(f), {
      kind: "CHANGED_FIELDS",
      side: "A",
    });
    expect(released).toBe(2);
    await settle(clock);
    expect(crossed()).toBe(5);
    expect((await holds(f))["CHANGED_FIELDS:A"]).toMatchObject({
      held: false,
      allowance: 6,
    });
  });

  it("holds a status moved away from ACTIVE over its limit, while the rest of the pass still syncs", async () => {
    const f = await productPair();
    await limit(f, { STATUS_AWAY: 1 });
    const links = [await twins(f), await twins(f), await twins(f)];
    for (const { a } of links)
      await fake.edit(f.a, a.id, { status: "UNLISTED", vendor: "Moved" });
    await settle(clock);
    expect(links.map(({ b }) => fake.get(f.b, b.id)!.vendor)).toEqual([
      "Moved",
      "Moved",
      "Moved",
    ]);
    expect(
      links.filter(({ b }) => fake.get(f.b, b.id)!.status === "UNLISTED"),
    ).toHaveLength(1);
    expect((await holds(f))["STATUS_AWAY:A"]).toMatchObject({ held: true });
  });

  it("holds automatic overwrites over their limit", async () => {
    const f = await productPair();
    await limit(f, { AUTO_OVERWRITES: 1 });
    const links = [await twins(f), await twins(f)];
    for (const { a, b } of links) {
      await fake.edit(f.b, b.id, { title: "B wrote" }, false);
      await fake.edit(f.a, a.id, { title: "A wrote later" });
    }
    await settle(clock);
    expect(
      links.filter(({ b }) => fake.get(f.b, b.id)!.title === "A wrote later"),
    ).toHaveLength(1);
    expect(
      await prisma.syncConflict.count({
        where: { workspaceId: f.workspaceId, code: "AUTO_OVERWRITE" },
      }),
    ).toBe(1);
    expect((await holds(f))["AUTO_OVERWRITES:A"]).toMatchObject({ held: true });
  });

  it("Undo writes the other store's values back into the held links", async () => {
    const f = await productPair();
    await limit(f, { CHANGED_FIELDS: 1 });
    const links = [await twins(f), await twins(f), await twins(f)];
    for (const { b } of links)
      await fake.edit(f.b, b.id, { title: "Mistake", tags: ["oops"] });
    await settle(clock);
    expect(
      links.filter(({ a }) => fake.get(f.a, a.id)!.title === "Mistake"),
    ).toHaveLength(1);
    await undoGuardHold(owner(f), { kind: "CHANGED_FIELDS", side: "B" });
    await settle(clock);
    const held = links.filter(
      ({ a }) => fake.get(f.a, a.id)!.title !== "Mistake",
    );
    expect(held).toHaveLength(2);
    for (const { a, b } of held) {
      expect(fake.get(f.b, b.id)!.title).toBe("Hat");
      expect(fake.get(f.b, b.id)!.tags).toEqual([]);
      expect(fake.get(f.a, a.id)!.tags).toEqual([]);
    }
    expect((await holds(f))["CHANGED_FIELDS:B"]).toBeUndefined();
  });

  it("Undo applies once, to what its hold left unwritten: an edit typed in the held store after the click stands", async () => {
    const f = await productPair();
    await limit(f, { CHANGED_FIELDS: 1 });
    const links = [await twins(f), await twins(f), await twins(f)];
    for (const { b } of links) await fake.edit(f.b, b.id, { title: "Mistake" });
    await settle(clock);
    const held = links.filter(({ a }) => fake.get(f.a, a.id)!.title !== "Mistake");
    expect(held).toHaveLength(2);
    await undoGuardHold(owner(f), { kind: "CHANGED_FIELDS", side: "B" });
    await clock.advance(1_000);
    // The owner pauses before the Undo passes run, and a person fixes one product in B.
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: {
        status: "PAUSED",
        pauseReason: "OWNER",
        pausedFrom: "ON",
        pausedAt: await databaseNow(),
      },
    });
    await settle(clock);
    const [fixed, untouched] = held;
    await fake.edit(f.b, fixed.b.id, { title: "Fixed by hand in B" });
    await settle(clock);
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: { status: "ON", pauseReason: null, pausedFrom: null, pausedAt: null },
    });
    await settle(clock);
    // The person's later edit is not rebased away: it is a change of its own, which the
    // guard counts like any other.
    expect(fake.get(f.b, fixed.b.id)!.title).toBe("Fixed by hand in B");
    expect(fake.get(f.a, fixed.a.id)!.title).toBe("Hat");
    expect(await overwrites(fixed.link.id)).toEqual([]);
    // The product nobody touched is undone as the owner chose.
    expect(fake.get(f.b, untouched.b.id)!.title).toBe("Hat");
    expect(fake.get(f.a, untouched.a.id)!.title).toBe("Hat");
    // The same Undo pass run again finds nothing to undo: the rebase is applied once, and
    // a later edit in the held store is not written over.
    const before = fake.mutations().length;
    const undo = (await passes(untouched.link.id)).find(
      (job) => (job.payload as { choice?: unknown }).choice,
    )!;
    await fake.edit(f.b, untouched.b.id, { title: "Later in B" }, false);
    await prisma.$transaction(async (tx) =>
      queueJob(tx, {
        idempotencyKey: `again:${undo.id}`,
        workspaceId: f.workspaceId,
        operation: "PRODUCT_PASS",
        sourceShop: f.a,
        targetShop: f.b,
        lane: undo.lane,
        linkId: untouched.link.id,
        payload: undo.payload as Prisma.InputJsonObject,
        availableAt: await databaseNow(tx),
      }),
    );
    await settle(clock);
    expect(fake.get(f.b, untouched.b.id)!.title).toBe("Later in B");
    expect(fake.mutations().slice(before).filter((call) => call.shop === f.b)).toEqual([]);
  });

  it("counts a product with changed fields once per window, however often it is edited", async () => {
    const f = await productPair();
    await limit(f, { CHANGED_FIELDS: 3 });
    const one = await twins(f);
    const other = await twins(f);
    for (const title of ["T1", "T2", "T3", "T4"]) {
      await fake.edit(f.a, one.a.id, { title });
      await settle(clock);
    }
    expect((await holds(f))["CHANGED_FIELDS:A"]).toBeUndefined();
    expect(fake.get(f.b, one.b.id)!.title).toBe("T4");
    // Another product's edit is not held by the first product's edits.
    await fake.edit(f.a, other.a.id, { title: "Other product" });
    await settle(clock);
    expect(fake.get(f.b, other.b.id)!.title).toBe("Other product");
    expect(
      await prisma.guardCounter.aggregate({
        where: { workspaceId: f.workspaceId, kind: "CHANGED_FIELDS", side: "A" },
        _sum: { count: true },
      }),
    ).toMatchObject({ _sum: { count: 2 } });
  });

  it("a held overwrite keeps its winner when the app writes the loser's other fields: the older value never wins", async () => {
    const f = await productPair();
    await limit(f, { AUTO_OVERWRITES: 1 });
    // One unrelated overwrite from A uses A's allowance.
    const first = await twins(f);
    await fake.edit(f.b, first.b.id, { title: "x" }, false);
    await fake.edit(f.a, first.a.id, { title: "y" });
    await settle(clock);
    const { a, b, link } = await twins(f);
    await fake.edit(f.b, b.id, { title: "Older B title" }, false);
    await fake.edit(f.a, a.id, { title: "Newer A title", vendor: "A vendor" });
    await settle(clock);
    expect((await holds(f))["AUTO_OVERWRITES:A"]).toMatchObject({ held: true });
    // The vendor crossed, which moved B's updatedAt past A's edit; the title waits.
    expect(fake.get(f.b, b.id)!.vendor).toBe("A vendor");
    expect(fake.get(f.a, a.id)!.title).toBe("Newer A title");
    expect(fake.get(f.b, b.id)!.title).toBe("Older B title");
    expect(
      (await overwrites(link.id)).filter(
        (row) => (row.details as { landed?: unknown }).landed === true,
      ),
    ).toEqual([]);
    // Let these through: the newer title wins as decided, logged once as pinned.
    await letGuardThrough(owner(f), { kind: "AUTO_OVERWRITES", side: "A" });
    await settle(clock);
    expect(fake.get(f.b, b.id)!.title).toBe("Newer A title");
    const landed = (await overwrites(link.id)).filter(
      (row) => (row.details as { landed?: unknown }).landed === true,
    );
    expect(landed.map((row) => row.details)).toEqual([
      expect.objectContaining({ winner: "A", pinned: true }),
    ]);
    expect(landed[0].field).toBe("title");
    expect((await reload(link.id)).linkSides.find((s) => s.side === "B")!.rejected).toEqual({});
  });

  it("Undo acts only on the signed-in owner's own pair", async () => {
    const f = await productPair();
    await limit(f, { CHANGED_FIELDS: 1 });
    const links = [await twins(f), await twins(f)];
    for (const { b } of links) await fake.edit(f.b, b.id, { title: "Mistake" });
    await settle(clock);
    const before = await holds(f);
    expect(before["CHANGED_FIELDS:B"]).toMatchObject({ held: true });
    // A workspace with no automation answers 404; one with its own answers that
    // nothing is held there. Neither touches this pair.
    const bare = await syncingPair(null);
    await expect(
      undoGuardHold(
        { shop: bare.a, userId: "101", role: "OWNER" },
        { kind: "CHANGED_FIELDS", side: "B" },
      ),
    ).rejects.toMatchObject({ status: 404 });
    const stranger = await syncingPair("ON");
    await expect(
      undoGuardHold(
        { shop: stranger.a, userId: "101", role: "OWNER" },
        { kind: "CHANGED_FIELDS", side: "B" },
      ),
    ).rejects.toMatchObject({ code: "NOT_HELD" });
    expect(await holds(f)).toEqual(before);
    expect(
      await prisma.syncJob.count({
        where: {
          workspaceId: f.workspaceId,
          payload: { path: ["choice", "action"], equals: "UNDO" },
        },
      }),
    ).toBe(0);
  });

  it("a wiped store stops everything from its side: no product is marked gone and no edit crosses", async () => {
    const f = await productPair({ sweeps: true });
    const links = [];
    for (let i = 0; i < 12; i++) links.push(await twins(f));
    for (const { b } of links.slice(1)) fake.stores.get(f.b)!.delete(b.id);
    await settle(clock);
    expect((await holds(f))["WIPED:B"]).toMatchObject({ held: true });
    await fake.edit(f.b, links[0].b.id, { title: "From a wiped store" });
    await settle(clock);
    expect(fake.get(f.a, links[0].a.id)!.title).toBe("Hat");
    for (const { link } of links)
      expect((await reload(link.id)).state).toBe("ACTIVE");
    expect(fake.mutations()).toEqual([]);
    // The owner checked the store and lets it through: the waiting edit crosses.
    await letGuardThrough(owner(f), { kind: "WIPED", side: "B" });
    await settle(clock);
    expect((await holds(f))["WIPED:B"]).toMatchObject({ held: false });
    expect(fake.get(f.a, links[0].a.id)!.title).toBe("From a wiped store");
  });
});
