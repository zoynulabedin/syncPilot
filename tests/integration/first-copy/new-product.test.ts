import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { newProductHooks } from "../../../app/services/new-product.server";
import { pauseWorkspacePairs, resumePair } from "../../../app/services/pair-controls.server";
import { resolveCopyHold } from "../../../app/services/switch-on.server";
import { useSimulatedClock } from "../simulated-clock";
import { syncingPair } from "../two-way-fixtures";
import { fake } from "./fake-catalog";
import {
  Driver,
  MINUTE,
  SECOND,
  freshPair,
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

/** A switched-on pair whose first copy (of one product) has finished. */
async function onPair(clock: ReturnType<typeof useSimulatedClock>) {
  const f = await freshPair();
  const d = new Driver(f, clock);
  fake.product(f.a);
  await switchOn(d);
  await untilCopied(d);
  return { f, d };
}
/** A person creates a product in the admin; Shopify sends products/create. */
async function created(shop: string, fields: Parameters<typeof fake.product>[1] = {}) {
  const product = fake.product(shop, fields);
  await fake.deliverProduct(shop, product, "PRODUCTS_CREATE");
  return product;
}
const newProductJobs = (workspaceId: string) =>
  prisma.syncJob.findMany({
    where: { workspaceId, operation: "NEW_PRODUCT" },
    include: { syncAttempts: true },
    orderBy: { createdAt: "asc" },
  });

describe.skipIf(!process.env.TEST_DATABASE_URL)("new products after Start (5.3)", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    expect(fake.crossed()).toEqual([]);
    newProductHooks.effect = undefined;
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("a product made in B is copied to A once, with the marker; the echo of the app's own create copies nothing back", async () => {
    const { f, d } = await onPair(clock);
    const scarf = await created(f.b, { title: "Scarf" });
    await d.run(10 * MINUTE, async () =>
      fake.products(f.a).some((p) => p.title === "Scarf"),
    );
    await d.run(5 * MINUTE);
    const link = await linkOf(f, scarf.id);
    expect(link).toMatchObject({ state: "ACTIVE", createdBy: "NEW_PRODUCT", originSide: "B" });
    const copy = fake.products(f.a).find((p) => p.title === "Scarf")!;
    expect(copy.marker).toBe(link.linkKey);
    expect(link.sourceProductGid).toBe(copy.id);
    // The copy's own products/create was classified: its marker names the link, so no bounce.
    expect(fake.products(f.a)).toHaveLength(2);
    expect(fake.products(f.b)).toHaveLength(2);
    expect(fake.creates(f.b)).toHaveLength(1);
    expect(fake.creates(f.a)).toHaveLength(1);
    const codes = (await newProductJobs(f.workspaceId)).flatMap((job) =>
      job.syncAttempts.map((attempt) => attempt.errorCode),
    );
    expect(codes).toContain("COPY_QUEUED");
    expect(codes.filter((code) => code === "COPY_QUEUED")).toHaveLength(1);
  });

  it("settles until the product is 30 s old, so one copy covers a person still adding variants", async () => {
    const { f, d } = await onPair(clock);
    const scarf = await created(f.b, { title: "Scarf", variants: [{}] });
    await d.run(10 * SECOND);
    scarf.variants.push({
      ...scarf.variants[0],
      id: `${scarf.variants[0].id}9`,
      sku: "SCARF-2",
      item: `${scarf.variants[0].item}9`,
      options: [["Size", "L"]],
    });
    scarf.options[0].values.push("L");
    fake.store(f.b).items.set(`${scarf.variants[0].item}9`, { tracked: true, product: scarf.id });
    await fake.deliverProduct(f.b, scarf);
    await d.run(10 * MINUTE, async () => fake.creates(f.a).length > 0);
    expect(fake.creates(f.a)).toHaveLength(1);
    const input = fake.creates(f.a)[0].variables.input as { variants: unknown[] };
    expect(input.variants).toHaveLength(2);
  });

  it("the in-flight gate holds a new product while a copy into its store started in its first minute", async () => {
    const { f, d } = await onPair(clock);
    const now = await databaseNow();
    // A copy from A into B is in flight, its GID in B unknown.
    const origin = fake.product(f.a);
    const inFlight = await prisma.productMapping.create({
      data: {
        workspaceId: f.workspaceId,
        sourceShopDomain: f.a,
        sourceProductGid: origin.id,
        targetShopDomain: f.b,
        linkKey: randomUUID(),
        state: "COPYING",
        originSide: "A",
        copyStartedAt: now,
      },
    });
    // Its job waits (an unknown outcome being looked into), so re-arm leaves it alone.
    await prisma.syncJob.create({
      data: {
        workspaceId: f.workspaceId,
        policyId: "",
        operation: "PRODUCT_COPY",
        sourceShop: f.a,
        targetShop: f.b,
        lane: 0,
        linkId: inFlight.id,
        idempotencyKey: `copy:${inFlight.id}:0`,
        availableAt: new Date(now.getTime() + 3_600_000),
        payload: { round: 0, fromSide: "A" },
      },
    });
    // A product with no marker appears in B: it may be that copy.
    const stranger = await created(f.b, { title: "Maybe the copy" });
    await d.run(2 * MINUTE);
    const [job] = (await newProductJobs(f.workspaceId)).filter(
      (j) => (j.payload as { gid?: string }).gid === stranger.id,
    );
    expect(job.syncAttempts.map((a) => a.errorCode)).toContain("COPY_IN_FLIGHT");
    expect(
      await prisma.productMapping.count({
        where: { workspaceId: f.workspaceId, targetProductGid: stranger.id },
      }),
    ).toBe(0);
    expect(fake.creates(f.a)).toHaveLength(0);
  });

  it("excludes a kind the copy never sends, and with a trial tag an untagged product, as EXCLUDED links", async () => {
    const { f, d } = await onPair(clock);
    const card = await created(f.b, { title: "Gift card", giftCard: true });
    await d.run(5 * MINUTE);
    expect(await linkOf(f, card.id)).toMatchObject({ state: "EXCLUDED", holdReason: "GIFT_CARD" });
    await prisma.pairAutomation.updateMany({
      where: { storePairId: f.pair.id },
      data: { trialTag: "trial" },
    });
    const plain = await created(f.b, { title: "Untagged", tags: [] });
    const tagged = await created(f.b, { title: "Tagged", tags: ["trial"] });
    await d.run(10 * MINUTE, async () => fake.products(f.a).some((p) => p.title === "Tagged"));
    expect(await linkOf(f, plain.id)).toMatchObject({ state: "EXCLUDED", holdReason: "TRIAL" });
    expect((await linkOf(f, tagged.id)).state).toBe("ACTIVE");
    expect(fake.creates(f.a)).toHaveLength(1);
  });

  it("ORPHAN_MARKER: Treat as new copies the product once and does not hold again; Leave it stops the row coming back", async () => {
    const { f, d } = await onPair(clock);
    const stray = await created(f.b, { title: "Stray", marker: randomUUID() });
    const other = await created(f.b, { title: "Other stray", marker: randomUUID() });
    await d.run(5 * MINUTE);
    const rows = await prisma.syncConflict.findMany({
      where: { workspaceId: f.workspaceId, code: "ORPHAN_MARKER", status: "OPEN" },
    });
    expect(rows.map((row) => row.resourceId).sort()).toEqual([stray.id, other.id].sort());
    expect(fake.creates(f.a)).toHaveLength(0);
    const row = (id: string) => rows.find((r) => r.resourceId === id)!.id;
    await resolveCopyHold(owner(f), { conflictId: row(stray.id), action: "TREAT_AS_NEW" });
    await resolveCopyHold(owner(f), { conflictId: row(other.id), action: "LEAVE_IT" });
    await d.run(10 * MINUTE, async () => fake.creates(f.a).length > 0);
    await d.run(5 * MINUTE);
    expect(fake.creates(f.a)).toHaveLength(1);
    expect((await linkOf(f, stray.id)).state).toBe("ACTIVE");
    expect(await linkOf(f, other.id)).toMatchObject({ state: "EXCLUDED", holdReason: "LEFT_ALONE" });
    // Leave it: a later delivery for it is ignored, and no new row opens.
    await fake.deliverProduct(f.b, other);
    await d.run(2 * MINUTE);
    expect(
      await prisma.syncConflict.count({
        where: { workspaceId: f.workspaceId, code: "ORPHAN_MARKER", status: "OPEN" },
      }),
    ).toBe(0);
    expect(fake.creates(f.a)).toHaveLength(1);
  });

  it("the new-product guard: over its limit, the product holds, with no link and nothing sent", async () => {
    const { f, d } = await onPair(clock);
    await prisma.pairAutomation.updateMany({
      where: { storePairId: f.pair.id },
      data: { limits: { guard: { NEW_PRODUCTS: 1 } } },
    });
    const first = await created(f.b, { title: "First" });
    const second = await created(f.b, { title: "Second" });
    await d.run(10 * MINUTE, async () => fake.creates(f.a).length > 0);
    await d.run(5 * MINUTE);
    expect(fake.creates(f.a)).toHaveLength(1);
    const linked = await prisma.productMapping.findMany({
      where: { workspaceId: f.workspaceId, targetProductGid: { in: [first.id, second.id] } },
    });
    expect(linked).toHaveLength(1);
    const automation = await prisma.pairAutomation.findUniqueOrThrow({
      where: { storePairId: f.pair.id },
    });
    expect((automation.holds as Record<string, { held: boolean }>)["NEW_PRODUCTS:B"].held).toBe(true);
  });

  it("sales on products not yet fed during a first copy: each is copied once, by the feed, and none counts under the new-product guard", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const products = [fake.product(f.a), fake.product(f.a), fake.product(f.a)];
    const { started } = await switchOn(d);
    expect(started).toBeDefined();
    // Sales arrive before the feed has run.
    for (const product of products) await fake.deliverProduct(f.a, product);
    await untilCopied(d);
    expect(fake.products(f.b)).toHaveLength(3);
    expect(fake.creates()).toHaveLength(3);
    expect(await prisma.syncJob.count({ where: { workspaceId: f.workspaceId, operation: "NEW_PRODUCT" } })).toBe(0);
    expect(
      await prisma.guardCounter.count({ where: { workspaceId: f.workspaceId, kind: "NEW_PRODUCTS" } }),
    ).toBe(0);
    for (const product of products)
      expect((await linkOf(f, product.id)).createdBy).toBe("FIRST_COPY");
  });

  it("a crash right after the link's transaction: the retry finds the link and the copy runs once", async () => {
    const { f, d } = await onPair(clock);
    let crashed = false;
    newProductHooks.effect = () => {
      if (crashed) return;
      crashed = true;
      throw new Error("worker died");
    };
    const scarf = await created(f.b, { title: "Scarf" });
    await d.run(10 * MINUTE, async () => fake.creates(f.a).length > 0);
    await d.run(5 * MINUTE);
    expect(crashed).toBe(true);
    expect(fake.creates(f.a)).toHaveLength(1);
    expect((await linkOf(f, scarf.id)).state).toBe("ACTIVE");
  });

  it("a scope change during a new-product copy, then Resume: the copy completes", async () => {
    const { f, d } = await onPair(clock);
    // The scope change lands just after the new product's link: the pair pauses and the
    // queued writers are cancelled, as a scope change does.
    newProductHooks.effect = async () => {
      newProductHooks.effect = undefined;
      await prisma.$transaction((tx) => pauseWorkspacePairs(tx, f.workspaceId, "SCOPE"));
      await prisma.syncJob.updateMany({
        where: { workspaceId: f.workspaceId, operation: "PRODUCT_COPY", status: { in: ["PENDING", "RETRY"] } },
        data: { status: "CANCELLED" },
      });
    };
    const scarf = await created(f.b, { title: "Scarf" });
    await d.run(10 * MINUTE);
    expect(fake.creates(f.a)).toHaveLength(0);
    await resumePair(owner(f));
    await d.run(10 * MINUTE, async () => (await linkOf(f, scarf.id)).state === "ACTIVE");
    expect(fake.creates(f.a)).toHaveLength(1);
  });

  it("an owner in another workspace gets 404 on a hold's answer", async () => {
    const { f, d } = await onPair(clock);
    await created(f.b, { title: "Stray", marker: randomUUID() });
    await d.run(5 * MINUTE);
    const row = await prisma.syncConflict.findFirstOrThrow({
      where: { workspaceId: f.workspaceId, code: "ORPHAN_MARKER" },
    });
    const elsewhere = await syncingPair("ON");
    await expect(
      resolveCopyHold(
        { shop: elsewhere.a, userId: "101", role: "OWNER" },
        { conflictId: row.id, action: "TREAT_AS_NEW" },
      ),
    ).rejects.toMatchObject({ status: 404 });
  });
});
