import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { rearmCopies, skuGuard } from "../../../app/services/first-copy.server";
import { pausePair, resumePair, turnOffPair } from "../../../app/services/pair-controls.server";
import { startPair } from "../../../app/services/switch-on.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-catalog";
import {
  Driver,
  MINUTE,
  copyOf,
  freshPair,
  linkOf,
  links,
  owner,
  quietSweeps,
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

type Clock = ReturnType<typeof useSimulatedClock>;
/** A switched-on pair whose first copy (of one product) has finished. */
async function onPair(clock: Clock) {
  const f = await freshPair();
  const d = new Driver(f, clock);
  fake.product(f.a);
  await switchOn(d);
  await untilCopied(d);
  return { f, d };
}
type Pair = Awaited<ReturnType<typeof freshPair>>;
const openRows = (f: Pair, code: string, resourceId: string) =>
  prisma.syncConflict.count({
    where: { workspaceId: f.workspaceId, code, resourceId, status: "OPEN" },
  });
const withSku = (shop: string, sku: string | null) =>
  fake
    .products(shop)
    .filter((product) => product.variants.some((variant) => variant.sku === sku))
    .map((product) => product.id);
/** A link of the pair holding one product of A, in a state of the test's choosing. */
const oneGidLink = (f: Pair, gid: string, state: string, holdReason: string | null = null) =>
  prisma.productMapping.create({
    data: {
      workspaceId: f.workspaceId,
      sourceShopDomain: f.a,
      sourceProductGid: gid,
      targetShopDomain: f.b,
      linkKey: randomUUID(),
      state,
      holdReason,
      originSide: "A",
      createdBy: "FIRST_COPY",
      copyStartedAt: state === "COPYING" ? new Date() : null,
    },
  });

describe.skipIf(!process.env.TEST_DATABASE_URL)("the copy's guards and waits", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    expect(fake.crossed()).toEqual([]);
    fake.beforeCall = undefined;
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("the SKU guard: a product made in B with the SKU of an origin product whose link is QUEUED holds SKU_AMBIGUOUS, and nothing is copied", async () => {
    const { f, d } = await onPair(clock);
    // An origin product the feed linked (QUEUED), its copy job waiting in lane 2.
    const p = fake.product(f.a, { title: "Origin P" });
    const link = await oneGidLink(f, p.id, "QUEUED");
    await prisma.syncJob.create({
      data: {
        idempotencyKey: `copy:${link.id}:0`,
        workspaceId: f.workspaceId,
        policyId: "",
        operation: "PRODUCT_COPY",
        sourceShop: f.a,
        targetShop: f.b,
        lane: 2,
        linkId: link.id,
        payload: { round: 0, fromSide: "A" },
        availableAt: new Date("2999-01-01T00:00:00Z"),
      },
    });
    const sku = p.variants[0].sku;
    const q = fake.product(f.b, { title: "Person Q", variants: [{ sku }] });
    await fake.deliverProduct(f.b, q, "PRODUCTS_CREATE");
    await d.run(10 * MINUTE);
    expect(withSku(f.a, sku)).toEqual([p.id]);
    expect(await openRows(f, "SKU_AMBIGUOUS", q.id)).toBe(1);
  });

  it("the SKU guard: a product whose link was stopped by hand (UNLINKED, both GIDs) is unlinked, so a product with its SKU holds", async () => {
    const { f, d } = await onPair(clock);
    const stopped = fake.product(f.a, { title: "Stopped" });
    const twin = fake.product(f.b, { title: "Stopped twin" });
    await prisma.productMapping.create({
      data: {
        workspaceId: f.workspaceId,
        sourceShopDomain: f.a,
        sourceProductGid: stopped.id,
        targetShopDomain: f.b,
        targetProductGid: twin.id,
        linkKey: randomUUID(),
        state: "UNLINKED",
      },
    });
    const sku = stopped.variants[0].sku;
    const q = fake.product(f.b, { title: "Q", variants: [{ sku }] });
    await fake.deliverProduct(f.b, q, "PRODUCTS_CREATE");
    await d.run(10 * MINUTE);
    expect(withSku(f.a, sku)).toEqual([stopped.id]);
    expect(await openRows(f, "SKU_AMBIGUOUS", q.id)).toBe(1);
  });

  it("stale claims: only a COPYING link's claim holds; a dead-lettered copy and Turn off release theirs", async () => {
    const { f } = await onPair(clock);
    // A held link kept the claim of a SKU it no longer copies.
    const held = await oneGidLink(f, `gid://shopify/Product/held-${randomUUID()}`, "HELD", "NEW_PRODUCTS");
    await prisma.skuClaim.create({
      data: { workspaceId: f.workspaceId, sku: "CLAIMED-1", productMappingId: held.id, originShop: f.a },
    });
    const { verdict } = await skuGuard({
      workspaceId: f.workspaceId,
      pair: f.pair,
      side: "B",
      skus: ["CLAIMED-1"],
      own: { gids: [] },
    });
    expect(verdict).toEqual({ action: "COPY" });
    // A copy whose job dead-lettered: re-arm makes it FAILED and releases its claims.
    const dead = await oneGidLink(f, `gid://shopify/Product/dead-${randomUUID()}`, "COPYING");
    await prisma.skuClaim.create({
      data: { workspaceId: f.workspaceId, sku: "DEAD-1", productMappingId: dead.id, originShop: f.a },
    });
    await prisma.syncJob.create({
      data: {
        idempotencyKey: `copy:${dead.id}:0`,
        workspaceId: f.workspaceId,
        policyId: "",
        operation: "PRODUCT_COPY",
        sourceShop: f.a,
        targetShop: f.b,
        lane: 0,
        linkId: dead.id,
        payload: { round: 0, fromSide: "A" },
        status: "DEAD_LETTER",
        lastError: "INVALID_INPUT: refused",
      },
    });
    await rearmCopies(await databaseNow());
    expect((await prisma.productMapping.findUniqueOrThrow({ where: { id: dead.id } })).state).toBe("FAILED");
    expect(await prisma.skuClaim.count({ where: { productMappingId: dead.id } })).toBe(0);
    // A copy under way when the owner turns the pair off.
    const copying = await oneGidLink(f, `gid://shopify/Product/copying-${randomUUID()}`, "COPYING");
    await prisma.skuClaim.create({
      data: { workspaceId: f.workspaceId, sku: "COPYING-1", productMappingId: copying.id, originShop: f.a },
    });
    await pausePair(owner(f));
    await turnOffPair(owner(f));
    expect(await prisma.productMapping.findUniqueOrThrow({ where: { id: copying.id } })).toMatchObject({
      state: "ABANDONED",
      holdReason: "TURNED_OFF",
    });
    expect(await prisma.skuClaim.count({ where: { productMappingId: copying.id } })).toBe(0);
  });

  it("a gone origin keeps step e's 2-minute wait: a create that lands late is found, never left a stray", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const hat = fake.product(f.a);
    fake.createFaults.push({ kind: "lostRequest" });
    // A person deletes the origin while the create is on its way.
    fake.beforeCall = (call) => {
      if (call.operation === "SyncPilotProductSet") fake.catalog.get(f.a)!.delete(hat.id);
    };
    await switchOn(d);
    await d.run(MINUTE, () => fake.creates().length === 1);
    fake.beforeCall = undefined;
    const link = await linkOf(f, hat.id);
    // The create lands a minute after it was sent.
    await d.run(MINUTE);
    const late = fake.product(f.b, { title: hat.title, marker: link.linkKey });
    await untilCopied(d);
    await d.run(5 * MINUTE);
    const after = await prisma.productMapping.findUniqueOrThrow({ where: { id: link.id } });
    expect(after.state).not.toBe("ABANDONED");
    expect(after.targetProductGid).toBe(late.id);
  });

  it("a NEW_PRODUCT queued before Start waits for the first copy's feed: the product is copied once, by the feed, outside the new-product guard", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const hat = fake.product(f.a, { createdAt: 0 });
    const { preview } = await switchOn(d, { start: false });
    // A delivery's NEW_PRODUCT, queued while the pair was off, has not run yet.
    const job = await prisma.syncJob.create({
      data: {
        idempotencyKey: `new:${f.a}:${hat.id}:1`,
        workspaceId: f.workspaceId,
        policyId: "",
        operation: "NEW_PRODUCT",
        sourceShop: f.a,
        targetShop: f.b,
        lane: 0,
        payload: { shop: f.a, gid: hat.id, version: 1 },
        availableAt: await databaseNow(),
      },
    });
    await startPair(owner(f), {
      previewId: preview.id,
      noOtherWriter: true,
      oversell: true,
      publications: { A: [], B: [] },
    });
    await quietSweeps(f);
    await untilCopied(d);
    await d.run(5 * MINUTE);
    expect(await linkOf(f, hat.id)).toMatchObject({ state: "ACTIVE", createdBy: "FIRST_COPY" });
    expect(fake.creates()).toHaveLength(1);
    expect(
      await prisma.guardCounter.count({ where: { workspaceId: f.workspaceId, kind: "NEW_PRODUCTS" } }),
    ).toBe(0);
    const codes = (await prisma.syncAttempt.findMany({ where: { jobId: job.id } })).map(
      (attempt) => attempt.errorCode,
    );
    expect(codes).toContain("WAITS_FOR_FEED");
    expect(codes).toContain("LINKED");
  });

  it("a QUEUED copy completes after Resume", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    fake.product(f.a);
    fake.product(f.a);
    // The owner pauses while the first create is on its way.
    let paused = false;
    fake.beforeCall = async (call) => {
      if (paused || call.operation !== "SyncPilotProductSet") return;
      paused = true;
      await pausePair(owner(f));
    };
    await switchOn(d);
    await d.run(10 * MINUTE, () => paused);
    await d.run(10 * MINUTE);
    fake.beforeCall = undefined;
    expect((await links(f)).map((link) => link.state).sort()).toEqual(["ACTIVE", "QUEUED"]);
    expect(fake.creates()).toHaveLength(1);
    await resumePair(owner(f));
    const run = await untilCopied(d);
    expect(run.status).toBe("COMPLETED");
    expect((await links(f)).map((link) => link.state)).toEqual(["ACTIVE", "ACTIVE"]);
    expect(fake.creates()).toHaveLength(2);
    expect(fake.products(f.b)).toHaveLength(2);
  });

  it("nothing is on sale before PRODUCT_PUBLISH: copies are created as drafts and take the origin's status once their stock has landed, with nothing written back", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const hat = fake.product(f.a, {
      variants: [{ stock: 7 }],
      publications: [fake.publication(f.a)],
    });
    const scarf = fake.product(f.a, { variants: [{ tracked: false }] });
    const draft = fake.product(f.a, { status: "DRAFT" });
    // What the copy looks like when the app sets its status.
    const seen = new Map<string, { status: string; stock: number | undefined }>();
    fake.beforeCall = (call) => {
      if (call.operation !== "SyncPilotProductFields" || call.shop !== f.b) return;
      const product = fake.get(f.b, (call.variables.product as { id: string }).id)!;
      seen.set(product.id, {
        status: product.status,
        stock: fake.level(f.b, product.variants[0].item, fake.location(f.b))?.available,
      });
    };
    await switchOn(d);
    await untilCopied(d);
    await d.run(5 * MINUTE);
    expect(
      fake.creates().map((call) => (call.variables.input as { status: string }).status),
    ).toEqual(["DRAFT", "DRAFT", "DRAFT"]);
    const copies = {
      hat: (await copyOf(f, hat.id))!,
      scarf: (await copyOf(f, scarf.id))!,
      draft: (await copyOf(f, draft.id))!,
    };
    expect(copies.hat.status).toBe("ACTIVE");
    expect(copies.scarf.status).toBe("ACTIVE");
    expect(copies.draft.status).toBe("DRAFT");
    // The status was set on the draft once its first number had landed, and on the
    // channel the original is on.
    expect(seen.get(copies.hat.id)).toEqual({ status: "DRAFT", stock: 7 });
    expect([...copies.hat.publications]).toEqual([fake.publication(f.b)]);
    expect(seen.has(copies.draft.id)).toBe(false);
    // The copy's base moved with the write: nothing goes back to the origin.
    const link = await linkOf(f, hat.id);
    expect(link.linkSides.find((side) => side.side === "B")!.base).toMatchObject({
      status: "ACTIVE",
    });
    await fake.deliverProduct(f.b, copies.hat);
    await d.run(2 * MINUTE);
    expect(
      fake.catalogCalls.filter(
        (call) => call.shop === f.a && call.operation === "SyncPilotProductFields",
      ),
    ).toEqual([]);
    expect(hat.status).toBe("ACTIVE");
    expect(copies.hat.status).toBe("ACTIVE");
  });
});
