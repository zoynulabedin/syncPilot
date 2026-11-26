import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { readHolds } from "../../../app/domain/guard-limits";
import { databaseNow } from "../../../app/services/database-clock.server";
import { queueFeed } from "../../../app/services/first-copy.server";
import { copyStatus, retryFailed, startPair } from "../../../app/services/switch-on.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-catalog";
import {
  Driver,
  HOUR,
  MINUTE,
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

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-catalog");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
    budgetBelowHalf: () => false,
  };
});

const startInput = (previewId: string, overrides: Record<string, unknown> = {}) => ({
  previewId,
  noOtherWriter: true,
  oversell: true,
  publications: { A: [], B: [] },
  ...overrides,
});

type Pair = Awaited<ReturnType<typeof freshPair>>;
/** The pair as Turn off leaves it: OFF, the origin kept. */
const turnedOff = (f: Pair) =>
  prisma.pairAutomation.create({
    data: {
      workspaceId: f.workspaceId,
      storePairId: f.pair.id,
      status: "OFF",
      limits: {},
      originSide: "A",
    },
  });
/** A row Turn off left: UNLINKED with both GIDs, or ABANDONED with one. */
const rowOf = (
  f: Pair,
  input: { a: string; b: string | null; linkKey?: string },
) =>
  prisma.productMapping.create({
    data: {
      workspaceId: f.workspaceId,
      sourceShopDomain: f.a,
      sourceProductGid: input.a,
      targetShopDomain: f.b,
      targetProductGid: input.b,
      linkKey: input.linkKey ?? randomUUID(),
      state: input.b ? "UNLINKED" : "ABANDONED",
      holdReason: "TURNED_OFF",
      originSide: "A",
      createdBy: "FIRST_COPY",
      copyRound: 1,
      copyStartedAt: new Date(),
    },
  });
const heldKinds = async (f: Pair) =>
  Object.entries(
    readHolds(
      (await prisma.pairAutomation.findUniqueOrThrow({ where: { storePairId: f.pair.id } }))
        .holds,
    ),
  )
    .filter(([, hold]) => hold.held)
    .map(([key]) => key);

describe.skipIf(!process.env.TEST_DATABASE_URL)("Start again after Turn off, and Start's refusals", () => {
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

  it("Turn off, then Start again with more than 100 links: every row is linked again and none copied, so no stock doubles and nothing holds", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    await turnedOff(f);
    const rows: { id: string; a: string; b: string }[] = [];
    // Each copy as the first copy made it: the origin's fields, its marker, 10 in stock.
    const pairOf = (marker: string | null) => {
      const a = fake.product(f.a, { variants: [{ stock: 10 }] });
      const b = fake.product(f.b, {
        marker,
        title: a.title,
        handle: a.handle,
        variants: [{ stock: 10, sku: a.variants[0].sku }],
      });
      return { a, b };
    };
    for (let i = 0; i < 103; i++) {
      const key = randomUUID();
      const { a, b } = pairOf(key);
      const link = await rowOf(f, { a: a.id, b: b.id, linkKey: key });
      rows.push({ id: link.id, a: a.variants[0].item, b: b.variants[0].item });
    }
    // Two links made by hand before the upgrade, with no LinkSide: Start links these too.
    for (let i = 0; i < 2; i++) {
      const { a, b } = pairOf(null);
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
      rows.push({ id: link.id, a: a.variants[0].item, b: b.variants[0].item });
    }
    // Five products added in A after Turn off: the allowance is ceil(5 x 1.05) = 6.
    for (let i = 0; i < 5; i++) fake.product(f.a, { title: `New ${i}` });
    const { preview } = await switchOn(d);
    // Only the sample shown is capped.
    expect(preview.figures.manualLinks).toHaveLength(100);
    expect(preview.figures.copy).toMatchObject({ products: 5, reused: 0 });
    const run = await untilCopied(d, 6 * HOUR);
    expect(run.status).toBe("COMPLETED");
    await d.run(10 * MINUTE);
    const linked = await prisma.productMapping.findMany({
      where: { id: { in: rows.map((row) => row.id) } },
      include: { linkSides: true },
    });
    expect(linked.filter((link) => link.state !== "ACTIVE")).toEqual([]);
    expect(linked.filter((link) => link.linkSides.length !== 2)).toEqual([]);
    const at = { A: fake.location(f.a), B: fake.location(f.b) };
    const wrong = rows.filter(
      (row) =>
        fake.level(f.a, row.a, at.A)?.available !== 10 ||
        fake.level(f.b, row.b, at.B)?.available !== 10,
    );
    expect(wrong).toEqual([]);
    // Only the five new products were created, and new products are not held.
    expect(fake.creates()).toHaveLength(5);
    expect(fake.products(f.b)).toHaveLength(110);
    expect(await heldKinds(f)).toEqual([]);
  }, 600_000);

  it("the turnedOff phase reads before it copies again: an UNLINKED row whose copy still exists is linked, not copied", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    await turnedOff(f);
    const a = fake.product(f.a, { variants: [{ stock: 10 }] });
    const key = randomUUID();
    const b = fake.product(f.b, { marker: key, variants: [{ stock: 10 }] });
    const row = await rowOf(f, { a: a.id, b: b.id, linkKey: key });
    await switchOn(d, { start: false });
    // A run that reaches the turnedOff phase with the row still UNLINKED, as one whose
    // relink was skipped would: Start's own linking and the relink phase are left out.
    const now = await databaseNow();
    await prisma.pairAutomation.update({
      where: { storePairId: f.pair.id },
      data: {
        status: "ON",
        turnedOnBy: `${f.a}:101`,
        turnedOnAt: now,
        publicationMap: { A: [], B: [] },
      },
    });
    const run = await prisma.firstCopyRun.create({
      data: {
        workspaceId: f.workspaceId,
        originShop: f.a,
        targetShop: f.b,
        startedBy: `${f.a}:101`,
        startedAt: now,
        counts: { previewed: 0, allowance: 1, cursor: { phase: "turnedOff", after: null } },
      },
    });
    await prisma.$transaction((tx) => queueFeed(tx, run, now));
    await quietSweeps(f);
    await untilCopied(d);
    await d.run(10 * MINUTE);
    expect(await linkOf(f, a.id)).toMatchObject({
      id: row.id,
      state: "ACTIVE",
      targetProductGid: b.id,
    });
    expect(fake.creates()).toHaveLength(0);
    expect(fake.level(f.a, a.variants[0].item, fake.location(f.a))?.available).toBe(10);
    expect(fake.level(f.b, b.variants[0].item, fake.location(f.b))?.available).toBe(10);
  });

  it("Turn off, a person deletes the copies, then Start: the preview counts them, the allowance covers them, and each is copied again", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    await turnedOff(f);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const a = fake.product(f.a, { variants: [{ stock: 10 }] });
      const link = await rowOf(f, {
        a: a.id,
        b: `gid://shopify/Product/deleted-${i}-${randomUUID()}`,
      });
      ids.push(link.id);
    }
    const { preview } = await switchOn(d);
    expect(preview.figures.copy).toMatchObject({ products: 0, reused: 3 });
    const run = await untilCopied(d);
    await d.run(5 * MINUTE);
    expect(run.status).toBe("COMPLETED");
    const rows = await prisma.productMapping.findMany({ where: { id: { in: ids } } });
    expect(rows.map((row) => row.state)).toEqual(["ACTIVE", "ACTIVE", "ACTIVE"]);
    expect(fake.creates()).toHaveLength(3);
    expect(await heldKinds(f)).toEqual([]);
  });

  it("the second Start: refused with a preview taken with the trial tag, without the two statements, and while a run is RUNNING; then it copies the rest", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    fake.product(f.a, { tags: ["trial"] });
    const untagged = fake.product(f.a);
    await switchOn(d, { trialTag: "trial" });
    await untilCopied(d);
    // A preview taken with the tag still set counts none of the trial's links.
    const tagged = await previewNow(d, "trial");
    await expect(startPair(owner(f), startInput(tagged.id))).rejects.toMatchObject({
      code: "TRIAL_PREVIEW",
    });
    const whole = await previewNow(d);
    expect(whole.figures.copy).toMatchObject({ reused: 1 });
    await expect(
      startPair(owner(f), startInput(whole.id, { noOtherWriter: false })),
    ).rejects.toMatchObject({ code: "STATEMENTS_REQUIRED" });
    // The trial's run still open (a first write still due) refuses the second Start.
    const trial = (await latestRun(f))!;
    await prisma.firstCopyRun.update({ where: { id: trial.id }, data: { status: "RUNNING" } });
    await expect(startPair(owner(f), startInput(whole.id))).rejects.toMatchObject({
      code: "COPY_RUNNING",
    });
    await prisma.firstCopyRun.update({ where: { id: trial.id }, data: { status: "COMPLETED" } });
    await startPair(owner(f), startInput(whole.id));
    await quietSweeps(f);
    const second = await untilCopied(d);
    expect(second.id).not.toBe(trial.id);
    expect((await linkOf(f, untagged.id)).state).toBe("ACTIVE");
    expect(await heldKinds(f)).toEqual([]);
  });

  it("PREVIEW_STALE: the origin drifting more than 5% from the preview, and the copy store gaining a product", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    for (let i = 0; i < 20; i++) fake.product(f.a);
    const { preview } = await switchOn(d, { start: false });
    // 20 to 22 is past 5% of 20.
    fake.product(f.a);
    fake.product(f.a);
    await expect(startPair(owner(f), startInput(preview.id))).rejects.toMatchObject({
      code: "PREVIEW_STALE",
    });
    const fresh = await previewNow(d);
    fake.product(f.b);
    await expect(startPair(owner(f), startInput(fresh.id))).rejects.toMatchObject({
      code: "PREVIEW_STALE",
    });
  });

  it("Start re-checks the location map: refused with none mapped, or with a map other than the preview's", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    fake.product(f.a);
    const { preview } = await switchOn(d, { start: false });
    const mapped = await prisma.locationMapping.findFirstOrThrow({
      where: { workspaceId: f.workspaceId },
    });
    await prisma.locationMapping.delete({ where: { id: mapped.id } });
    await expect(startPair(owner(f), startInput(preview.id))).rejects.toMatchObject({
      code: "LOCATION_REQUIRED",
    });
    await prisma.locationMapping.create({
      data: {
        workspaceId: f.workspaceId,
        sourceShopDomain: mapped.sourceShopDomain,
        sourceLocationGid: mapped.sourceLocationGid,
        targetShopDomain: mapped.targetShopDomain,
        targetLocationGid: "gid://shopify/Location/elsewhere",
      },
    });
    await expect(startPair(owner(f), startInput(preview.id))).rejects.toMatchObject({
      code: "PREVIEW_STALE",
    });
    expect(await latestRun(f)).toBeNull();
  });

  it("links the allowance held are shown in Needs a look, and Retry failed copies them and lifts the hold, so new products flow again", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    for (let i = 0; i < 3; i++) fake.product(f.a);
    await switchOn(d);
    // An allowance of one: the other two copies hold.
    const run = (await latestRun(f))!;
    await prisma.$executeRaw`UPDATE "FirstCopyRun" SET counts = counts || '{"allowance":1}'::jsonb WHERE id = ${run.id}`;
    await untilCopied(d);
    const held = (await links(f)).filter((link) => link.state === "HELD");
    expect(held.map((link) => link.holdReason)).toEqual(["NEW_PRODUCTS", "NEW_PRODUCTS"]);
    const rows = await prisma.syncConflict.findMany({
      where: { workspaceId: f.workspaceId, code: "NEW_PRODUCTS", status: "OPEN" },
    });
    expect(rows.map((row) => row.resourceId).sort()).toEqual(held.map((link) => link.id).sort());
    expect(await heldKinds(f)).toEqual(["NEW_PRODUCTS:A"]);
    expect((await copyStatus(f.workspaceId))!.retryFailed).toBe(true);
    expect(await retryFailed(owner(f))).toEqual({ retried: 2 });
    await d.run(10 * MINUTE, async () =>
      (await links(f)).every((link) => link.state === "ACTIVE"),
    );
    expect((await links(f)).map((link) => link.state)).toEqual(["ACTIVE", "ACTIVE", "ACTIVE"]);
    expect(fake.creates()).toHaveLength(3);
    expect(await heldKinds(f)).toEqual([]);
    expect(
      await prisma.syncConflict.count({
        where: { workspaceId: f.workspaceId, code: "NEW_PRODUCTS", status: "OPEN" },
      }),
    ).toBe(0);
    expect((await copyStatus(f.workspaceId))!.retryFailed).toBe(false);
    // A product made in A afterwards is copied: the hold no longer stops it.
    const later = fake.product(f.a, { title: "Later" });
    await fake.deliverProduct(f.a, later, "PRODUCTS_CREATE");
    await d.run(10 * MINUTE, () => fake.products(f.b).some((p) => p.title === "Later"));
    expect(fake.products(f.b).some((p) => p.title === "Later")).toBe(true);
  });

  it("the preview lists each excluded kind with its reason, options linked to metafields and other media; Start copies only the rest", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const plain = fake.product(f.a, { title: "Plain" });
    const excluded = {
      GIFT_CARD: fake.product(f.a, { giftCard: true }),
      BUNDLE: fake.product(f.a, { requiresComponents: true }),
      COMBINED_LISTING: fake.product(f.a, { combinedListingRole: "PARENT" }),
      SELLING_PLAN_ONLY: fake.product(f.a, { sellingPlanOnly: true }),
      OVER_250_VARIANTS: fake.product(f.a, {
        variants: Array.from({ length: 251 }, (_, i) => ({
          tracked: false,
          options: [["Size", `V${i}`]] as [string, string][],
        })),
      }),
    };
    const linked = fake.product(f.a, { linkedOption: true });
    const video = fake.product(f.a);
    video.media.push({
      id: `gid://shopify/Video/${randomUUID().slice(0, 8)}`,
      alt: "",
      status: "READY",
      url: "https://cdn.shopify.com/videos/clip.mp4",
      width: 1,
      height: 1,
      fileSize: 1,
      contentType: "VIDEO",
      createdAt: 0,
    });
    const { preview } = await switchOn(d, { start: false });
    expect(preview.figures.exclusions).toEqual({
      GIFT_CARD: 1,
      BUNDLE: 1,
      COMBINED_LISTING: 1,
      SELLING_PLAN_ONLY: 1,
      OVER_250_VARIANTS: 1,
    });
    expect([...preview.figures.excludedSamples].sort((x, y) => x.reason.localeCompare(y.reason))).toEqual(
      Object.entries(excluded)
        .map(([reason, product]) => ({ gid: product.id, reason }))
        .sort((x, y) => x.reason.localeCompare(y.reason)),
    );
    expect(preview.figures).toMatchObject({
      linkedOptions: 1,
      otherMedia: 1,
      copy: { products: 3 },
    });
    await startPair(owner(f), startInput(preview.id));
    await quietSweeps(f);
    await untilCopied(d);
    for (const [reason, product] of Object.entries(excluded))
      expect(await linkOf(f, product.id)).toMatchObject({ state: "EXCLUDED", holdReason: reason });
    for (const product of [plain, linked, video])
      expect((await linkOf(f, product.id)).state).toBe("ACTIVE");
    expect(fake.creates()).toHaveLength(3);
  });
});
