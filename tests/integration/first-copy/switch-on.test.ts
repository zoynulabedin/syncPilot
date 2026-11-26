import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { pausePair, turnOffPair } from "../../../app/services/pair-controls.server";
import {
  copyStatus,
  mapProposedLocations,
  startPair,
  watchOnly,
} from "../../../app/services/switch-on.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-catalog";
import {
  Driver,
  HOUR,
  MINUTE,
  copyOf,
  freshPair,
  latestRun,
  linkOf,
  links,
  owner,
  previewNow,
  quietSweeps,
  switchOn,
  switches,
  untilCopied,
} from "./harness";

const startInput = (previewId: string, overrides: Record<string, unknown> = {}) => ({
  previewId,
  noOtherWriter: true,
  oversell: true,
  publications: { A: [], B: [] },
  ...overrides,
});

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-catalog");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
    budgetBelowHalf: () => false,
  };
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("switch-on", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    // Each read and write named a product of the store it went to.
    expect(fake.crossed()).toEqual([]);
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("switch-on from a fresh pair, end to end: checks, preview, Start, feed, copies, first numbers, publish, the run's end", async () => {
    // AUTOMATIC off: the owner-started copy runs in its own window, as Manual.
    switches({ SYNC: true, INVENTORY: true, AUTOMATIC: false });
    const f = await freshPair();
    const d = new Driver(f, clock);
    const online = fake.publication(f.a);
    const hat = fake.product(f.a, {
      title: "Winter hat",
      tags: ["warm"],
      images: 1,
      publications: [online],
      variants: [{ stock: 7 }, { stock: 3 }],
    });
    const scarf = fake.product(f.a, {
      title: "Scarf",
      variants: [{ tracked: false }],
    });
    const card = fake.product(f.a, { title: "Gift card", giftCard: true });
    const { preview } = await switchOn(d);
    expect(preview.figures).toMatchObject({
      origin: "A",
      refusal: null,
      copy: { products: 2, goLive: 1, notOnSale: 1 },
      exclusions: { GIFT_CARD: 1 },
    });
    // The status line counts the previewed products before the feed has linked them.
    expect((await copyStatus(f.workspaceId))!.line).toMatch(/^Copying: 0 of 2 products/);
    const run = await untilCopied(d, 2 * HOUR);
    expect(run.status).toBe("COMPLETED");
    // Images are polled apart; the product does not wait for them.
    await d.run(2 * MINUTE);

    // Each product has one link, holding both GIDs, linked with bases on both sides.
    const copy = (await copyOf(f, hat.id))!;
    const link = await linkOf(f, hat.id);
    expect(link).toMatchObject({
      state: "ACTIVE",
      createdBy: "FIRST_COPY",
      originSide: "A",
      targetProductGid: copy.id,
    });
    expect(link.linkSides).toHaveLength(2);
    expect(copy).toMatchObject({ title: "Winter hat", tags: ["warm"] });
    expect(copy.variants.map((v) => v.sku)).toEqual(hat.variants.map((v) => v.sku));
    expect(copy.media).toHaveLength(1);
    // Created with no quantities; the first numbers come from the stock lane.
    for (const call of fake.creates())
      expect(JSON.stringify(call.variables)).not.toContain("inventoryQuantities");
    const location = fake.location(f.b);
    expect(fake.level(f.b, copy.variants[0].item, location)?.available).toBe(7);
    expect(fake.level(f.b, copy.variants[1].item, location)?.available).toBe(3);
    // Published once, only where the original is on sale.
    expect([...copy.publications]).toEqual([fake.publication(f.b)]);
    expect((await copyOf(f, scarf.id))!.publications.size).toBe(0);
    expect(
      await prisma.syncJob.count({
        where: { linkId: link.id, operation: "PRODUCT_PUBLISH" },
      }),
    ).toBe(1);
    // The image paired by its filename token once READY.
    expect(
      await prisma.mediaLink.findMany({ where: { productMappingId: link.id } }),
    ).toMatchObject([{ state: "ACTIVE", gidA: hat.media[0].id, gidB: copy.media[0].id }]);
    // The gift card was never sent.
    expect((await linkOf(f, card.id)).state).toBe("EXCLUDED");
    expect(fake.creates()).toHaveLength(2);
    // The run's end: a full sweep of both stores.
    expect(
      await prisma.syncJob.count({
        where: { workspaceId: f.workspaceId, operation: "CATALOG_SWEEP" },
      }),
    ).toBe(2);
    const started = await prisma.auditEvent.findFirstOrThrow({
      where: { workspaceId: f.workspaceId, action: "TWO_WAY_STARTED" },
    });
    expect(started.details).toMatchObject({
      statements: {
        noOtherWriter: { by: `${f.a}:101` },
        oversell: { by: `${f.a}:101` },
      },
    });
    expect((await links(f)).filter((l) => l.state === "ACTIVE")).toHaveLength(2);
  });

  it("switch-on choices: Start needs both statements and the write switches; a publication the owner unticked is never used", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const hat = fake.product(f.a, { publications: [fake.publication(f.a)] });
    const { preview } = await switchOn(d, { start: false });
    await expect(
      startPair(owner(f), startInput(preview.id, { oversell: false })),
    ).rejects.toMatchObject({ code: "STATEMENTS_REQUIRED" });
    switches({ SYNC: true, INVENTORY: false, AUTOMATIC: true });
    await expect(startPair(owner(f), startInput(preview.id))).rejects.toMatchObject({
      code: "WRITES_DISABLED",
    });
    switches();
    // Pre-selected by name in both stores, then unticked by the owner.
    expect(preview.figures.publications.B[0]).toMatchObject({ selected: true });
    await startPair(owner(f), startInput(preview.id));
    await quietSweeps(f);
    await untilCopied(d);
    expect((await copyOf(f, hat.id))!.publications.size).toBe(0);
    expect(
      await prisma.syncJob.findFirstOrThrow({
        where: { workspaceId: f.workspaceId, operation: "PRODUCT_PUBLISH" },
      }),
    ).toMatchObject({ status: "SUCCEEDED" });
    // Start is refused on an ON pair without a trial tag.
    const again = await previewNow(d);
    await expect(startPair(owner(f), startInput(again.id))).rejects.toMatchObject({
      code: "ALREADY_ON",
    });
  });

  it("the one-click map appears only when each store has exactly one online-order location that is not a fulfillment service, and maps nothing until clicked", async () => {
    const f = await freshPair();
    fake.shops.get(f.b)!.locations.push({
      id: "gid://shopify/Location/fulfil",
      name: "3PL",
      isActive: true,
      fulfillsOnlineOrders: true,
      isFulfillmentService: true,
    });
    // A fulfillment service is never offered; one online location each remains.
    expect(await prisma.locationMapping.count({ where: { workspaceId: f.workspaceId } })).toBe(0);
    await mapProposedLocations(owner(f));
    expect(
      await prisma.locationMapping.findFirstOrThrow({ where: { workspaceId: f.workspaceId } }),
    ).toMatchObject({ sourceLocationGid: fake.location(f.a), targetLocationGid: fake.location(f.b) });
    // Two online locations in one store: no proposal.
    const g = await freshPair();
    fake.shops.get(g.a)!.locations.push({
      id: "gid://shopify/Location/second",
      name: "Shop",
      isActive: true,
      fulfillsOnlineOrders: true,
      isFulfillmentService: false,
    });
    await expect(mapProposedLocations(owner(g))).rejects.toMatchObject({ code: "NO_PROPOSAL" });
    expect(await prisma.locationMapping.count({ where: { workspaceId: g.workspaceId } })).toBe(0);
  });

  it("refuses Start while the other store has products that no link holds, in plain words", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    fake.product(f.a);
    fake.product(f.a);
    fake.product(f.b);
    const { preview } = await switchOn(d, { start: false });
    expect(preview.figures.refusal).toBe(
      `Store ${f.b} has 1 products. SyncPilot copies into an empty store only. Delete them, or link each one by hand on Mappings, then try again.`,
    );
    await expect(startPair(owner(f), startInput(preview.id))).rejects.toMatchObject({
      code: "STORE_NOT_EMPTY",
    });
  });

  it("Start revokes standing consents, disables the pair's old policies, and a skipStock import leaves InventorySnapshot untouched", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    fake.product(f.a);
    const policy = await prisma.syncPolicy.create({
      data: {
        workspaceId: f.workspaceId,
        sourceShopDomain: f.a,
        targetShopDomain: f.b,
        enabled: false,
        status: "ACTIVE",
      },
    });
    const consent = await prisma.automaticConsent.create({
      data: {
        workspaceId: f.workspaceId,
        policyId: policy.id,
        fingerprint: "x",
        approvedBy: `${f.a}:101`,
        fields: ["title"],
        expiresAt: new Date(Date.now() + HOUR),
        intervalMinutes: 15,
        maxJobs: 1,
        maxChanges: 1,
        perRunChanges: 1,
      },
    });
    const snapshot = await prisma.inventorySnapshot.create({
      data: {
        shopDomain: f.a,
        inventoryItemGid: "gid://shopify/InventoryItem/kept",
        locationGid: fake.location(f.a),
        quantity: 5,
      },
    });
    const { preview } = await switchOn(d, { start: false });
    expect(await prisma.inventorySnapshot.findUnique({ where: { id: snapshot.id } })).not.toBeNull();
    await prisma.syncPolicy.update({ where: { id: policy.id }, data: { enabled: true } });
    await startPair(owner(f), startInput(preview.id));
    expect((await prisma.automaticConsent.findUniqueOrThrow({ where: { id: consent.id } })).status).toBe("REVOKED");
    expect((await prisma.syncPolicy.findUniqueOrThrow({ where: { id: policy.id } })).enabled).toBe(false);
    // The pair is ON with a run RUNNING: a second Start is refused.
    await expect(startPair(owner(f), startInput(preview.id))).rejects.toMatchObject({
      code: "ALREADY_ON",
    });
  });

  it("Watch only: offered only while OFF; an unknown product logs WOULD_COPY or WOULD_EXCLUDE and writes no link; Start from it re-baselines keys with a seedSide and re-seeds the rest", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    await mapProposedLocations(owner(f));
    await watchOnly(owner(f));
    await expect(watchOnly(owner(f))).rejects.toMatchObject({ code: "NOT_OFF" });
    await quietSweeps(f);
    const hat = fake.product(f.b);
    const card = fake.product(f.b, { giftCard: true });
    await fake.deliverProduct(f.b, hat, "PRODUCTS_CREATE");
    await fake.deliverProduct(f.b, card, "PRODUCTS_CREATE");
    await d.run(3 * MINUTE);
    const codes = (
      await prisma.syncAttempt.findMany({
        where: { job: { workspaceId: f.workspaceId, operation: "NEW_PRODUCT" } },
      })
    ).map((attempt) => attempt.errorCode);
    expect(codes).toEqual(expect.arrayContaining(["WOULD_COPY", "WOULD_EXCLUDE"]));
    expect(await prisma.productMapping.count({ where: { workspaceId: f.workspaceId } })).toBe(0);
    expect(fake.creates()).toHaveLength(0);
    // Two keys from earlier links: one with a seed side, one without.
    const location = await prisma.locationMapping.findFirstOrThrow({ where: { workspaceId: f.workspaceId } });
    const keyOf = async (seedSide: string | null) => {
      const link = await prisma.productMapping.create({
        data: {
          workspaceId: f.workspaceId,
          sourceShopDomain: f.a,
          sourceProductGid: `gid://shopify/Product/k${randomUUID().slice(0, 6)}`,
          targetShopDomain: f.b,
          targetProductGid: `gid://shopify/Product/k${randomUUID().slice(0, 6)}`,
          linkKey: randomUUID(),
        },
      });
      await prisma.linkSide.createMany({
        data: [
          { productMappingId: link.id, side: "A", shopDomain: f.a },
          { productMappingId: link.id, side: "B", shopDomain: f.b },
        ],
      });
      const variant = await prisma.variantMapping.create({
        data: {
          workspaceId: f.workspaceId,
          sourceShopDomain: f.a,
          sourceVariantGid: `gid://shopify/ProductVariant/${randomUUID().slice(0, 6)}`,
          targetShopDomain: f.b,
          targetVariantGid: `gid://shopify/ProductVariant/${randomUUID().slice(0, 6)}`,
          productMappingId: link.id,
        },
      });
      return prisma.stockKey.create({
        data: {
          workspaceId: f.workspaceId,
          storePairId: f.pair.id,
          variantMappingId: variant.id,
          locationMappingId: location.id,
          state: "ACTIVE",
          seedSide,
          agreed: 5,
          sides: {
            create: (["A", "B"] as const).map((side) => ({
              side,
              shopDomain: side === "A" ? f.a : f.b,
              itemGid: `gid://shopify/InventoryItem/${randomUUID().slice(0, 6)}`,
              locationGid: side === "A" ? location.sourceLocationGid : location.targetLocationGid,
              seen: 5,
            })),
          },
        },
      });
    };
    const seeded = await keyOf("A");
    const unseeded = await keyOf(null);
    // The watched store's products would block the copy; empty it, then Start.
    for (const product of fake.products(f.b)) await fake.remove(f.b, product.id, false);
    const preview = await previewNow(d);
    await startPair(owner(f), startInput(preview.id, { originSide: "A" }));
    expect(await prisma.stockKey.findUniqueOrThrow({ where: { id: seeded.id } })).toMatchObject({
      state: "ACTIVE",
      rebaselineFrom: "A",
    });
    expect(await prisma.stockKey.findUniqueOrThrow({ where: { id: unseeded.id } })).toMatchObject({
      state: "SEEDING",
      seedKnownOther: null,
    });
  });

  it("a link made by hand before the upgrade is listed with what differs, and Start links it with the winner the owner picked", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const a = fake.product(f.a, { title: "Hat (A)" });
    const b = fake.product(f.b, { title: "Hat (B)", variants: [{ sku: a.variants[0].sku }] });
    const link = await prisma.productMapping.create({
      data: {
        workspaceId: f.workspaceId,
        sourceShopDomain: f.a,
        sourceProductGid: a.id,
        targetShopDomain: f.b,
        targetProductGid: b.id,
        linkKey: randomUUID(),
        state: "ACTIVE",
      },
    });
    const { preview } = await switchOn(d, { start: false });
    expect(preview.figures.refusal).toBeNull();
    expect(preview.figures.manualLinks).toEqual([
      expect.objectContaining({ linkId: link.id, fields: expect.arrayContaining(["title"]) }),
    ]);
    // Neither store has a product no link holds: the owner picks the origin.
    expect(preview.figures.originChoice).toBe(true);
    await startPair(owner(f), startInput(preview.id, { winners: { [link.id]: "B" }, originSide: "A" }));
    await quietSweeps(f);
    await untilCopied(d);
    await d.run(5 * MINUTE);
    expect(await prisma.linkSide.count({ where: { productMappingId: link.id } })).toBe(2);
    expect(fake.get(f.a, a.id)!.title).toBe("Hat (B)");
    expect(fake.creates()).toHaveLength(0);
  });

  it("the whole catalog after a trial: a second Start copies the EXCLUDED(TRIAL) links of both stores under a new run, and the trial's copies and a held new product do not trigger the empty-store refusal", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    fake.product(f.a, { tags: ["trial"] });
    const untagged = fake.product(f.a);
    await switchOn(d, { trialTag: "trial" });
    const first = await untilCopied(d);
    expect(fake.products(f.b)).toHaveLength(1);
    expect(await linkOf(f, untagged.id)).toMatchObject({ state: "EXCLUDED", holdReason: "TRIAL" });
    // During the trial: an untagged product made in B, and one held SKU_AMBIGUOUS.
    const fromB = fake.product(f.b, { title: "Made in B" });
    await fake.deliverProduct(f.b, fromB, "PRODUCTS_CREATE");
    const twin = fake.product(f.b, { title: "Twin", variants: [{ sku: untagged.variants[0].sku }], tags: ["trial"] });
    await fake.deliverProduct(f.b, twin, "PRODUCTS_CREATE");
    await d.run(5 * MINUTE);
    expect(await linkOf(f, fromB.id)).toMatchObject({ state: "EXCLUDED", holdReason: "TRIAL" });
    expect(
      await prisma.syncConflict.count({
        where: { workspaceId: f.workspaceId, code: "SKU_AMBIGUOUS", resourceId: twin.id, status: "OPEN" },
      }),
    ).toBe(1);
    // The second Start: a fresh preview of what remains, no refusal, a new run.
    const preview = await previewNow(d);
    expect(preview.figures.refusal).toBeNull();
    await startPair(owner(f), startInput(preview.id));
    await quietSweeps(f);
    const second = await untilCopied(d);
    expect(second.id).not.toBe(first.id);
    expect(second.status).toBe("COMPLETED");
    expect((await linkOf(f, fromB.id)).state).toBe("ACTIVE");
    expect(fake.products(f.a).some((p) => p.title === "Made in B")).toBe(true);
    expect((await prisma.pairAutomation.findUniqueOrThrow({ where: { storePairId: f.pair.id } })).trialTag).toBeNull();
  });

  it("trial, Turn off, Start again: the untagged products of both stores are copied, a copy whose create response was lost is adopted, and a link stopped by hand stays stopped", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const tagged = fake.product(f.a, { tags: ["trial"] });
    const untagged = fake.product(f.a);
    // A link a person stopped by hand before any of this.
    const stoppedA = fake.product(f.a, { tags: ["trial"] });
    const stoppedB = fake.product(f.b);
    const stopped = await prisma.productMapping.create({
      data: {
        workspaceId: f.workspaceId,
        sourceShopDomain: f.a,
        sourceProductGid: stoppedA.id,
        targetShopDomain: f.b,
        targetProductGid: stoppedB.id,
        linkKey: randomUUID(),
        state: "UNLINKED",
      },
    });
    // The trial's one create lands, but its answer is lost; Turn off comes before the app looks.
    fake.createFaults.push({ kind: "lostResponse" });
    await switchOn(d, { trialTag: "trial" });
    await d.run(30 * MINUTE, () => fake.creates().length >= 1);
    const fromB = fake.product(f.b, { title: "Made in B" });
    await fake.deliverProduct(f.b, fromB, "PRODUCTS_CREATE");
    // NEW_PRODUCT gives it an EXCLUDED(TRIAL) link before the pause.
    await d.run(MINUTE, async () =>
      (await prisma.productMapping.count({ where: { workspaceId: f.workspaceId, targetProductGid: fromB.id } })) > 0,
    );
    await pausePair(owner(f));
    await prisma.syncJob.updateMany({
      where: { workspaceId: f.workspaceId, status: "RUNNING" },
      data: { status: "RETRY", leaseOwner: null, leaseUntil: null },
    });
    await turnOffPair(owner(f));
    expect((await latestRun(f))!.status).toBe("PARTIAL");
    expect(fake.products(f.b)).toHaveLength(3);
    const preview = await previewNow(d);
    expect(preview.figures.refusal).toBeNull();
    await startPair(owner(f), startInput(preview.id));
    await quietSweeps(f);
    await untilCopied(d);
    await d.run(5 * MINUTE);
    for (const product of [tagged, untagged])
      expect((await linkOf(f, product.id)).state).toBe("ACTIVE");
    expect((await linkOf(f, fromB.id)).state).toBe("ACTIVE");
    // Each product has exactly one copy: the lost one was adopted by its marker.
    expect(fake.products(f.b)).toHaveLength(4);
    expect(fake.products(f.a)).toHaveLength(4);
    expect(fake.creates(f.b)).toHaveLength(2);
    expect(await prisma.productMapping.findUniqueOrThrow({ where: { id: stopped.id } })).toMatchObject({
      state: "UNLINKED",
      holdReason: null,
    });
  });

  it("PRODUCT_COPY step b turns a reused row of an excluded kind into EXCLUDED, sending nothing", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const card = fake.product(f.a);
    // A row Turn off left, for a product that has since become a gift card.
    await prisma.pairAutomation.create({
      data: { workspaceId: f.workspaceId, storePairId: f.pair.id, status: "OFF", limits: {}, originSide: "A" },
    });
    const row = await prisma.productMapping.create({
      data: {
        workspaceId: f.workspaceId,
        sourceShopDomain: f.a,
        sourceProductGid: card.id,
        targetShopDomain: f.b,
        linkKey: randomUUID(),
        state: "ABANDONED",
        holdReason: "TURNED_OFF",
        originSide: "A",
      },
    });
    card.giftCard = true;
    await switchOn(d);
    await untilCopied(d);
    expect(await prisma.productMapping.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      state: "EXCLUDED",
      holdReason: "GIFT_CARD",
      copyRound: 1,
    });
    expect(fake.creates()).toHaveLength(0);
  });
});

