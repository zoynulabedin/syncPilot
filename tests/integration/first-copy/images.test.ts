import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { copyHooks } from "../../../app/services/first-copy.server";
import { rearmMediaFollowups } from "../../../app/services/image-pass.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-catalog";
import {
  Driver,
  MINUTE,
  copyOf,
  freshPair,
  linkOf,
  switchOn,
  switches,
  untilCopied,
} from "./harness";

/**
 * Package 6 wired to package 4 (WPAS-v2 5.2 g and i, 5.4 Images): a copy's images are
 * polled one row at a time by package 6's MEDIA_FOLLOWUP, the copy's variant images take
 * their mediaLinkId bases, nothing the copy made is written back, and an image not READY
 * at copy time is new to the first pass after it is READY.
 */
vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-catalog");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
    budgetBelowHalf: () => false,
  };
});

const IMAGE_WRITES = new Set([
  "SyncPilotFileReferences",
  "SyncPilotFileDelete",
  "SyncPilotReorderMedia",
  "SyncPilotVariantMediaAttach",
  "SyncPilotVariantMediaDetach",
  "SyncPilotStagedUpload",
]);
let from = 0;
/** Image and variant writes since `from`: adds are productUpdate calls with media. */
const writes = (shop?: string) =>
  fake.catalogCalls
    .slice(from)
    .filter(
      (call) =>
        (!shop || call.shop === shop) &&
        (IMAGE_WRITES.has(call.operation) ||
          ["SyncPilotVariantsUpdate", "SyncPilotVariantsCreate", "SyncPilotVariantsDelete"].includes(
            call.operation,
          ) ||
          (call.operation === "SyncPilotProductFields" && Array.isArray(call.variables.media))),
    );
const rows = (linkId: string) =>
  prisma.mediaLink.findMany({ where: { productMappingId: linkId }, orderBy: { id: "asc" } });
/** The copy is on sale and every image READY: later writes count. */
async function settled(d: Driver, shop: string, id: string, linkId: string) {
  await d.run(10 * MINUTE, async () => {
    const product = fake.get(shop, id);
    return (
      product?.status === "ACTIVE" &&
      product.media.every((m) => m.status === "READY") &&
      (await prisma.mediaLink.count({ where: { productMappingId: linkId, state: "ADDING" } })) === 0
    );
  });
  from = fake.catalogCalls.length;
}

describe.skipIf(!process.env.TEST_DATABASE_URL)("images of copied products", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    from = 0;
    fake.reset();
    switches();
  });
  afterEach(async () => {
    copyHooks.effect = undefined;
    expect(fake.crossed()).toEqual([]);
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("each image still processing is polled on its own by package 6's MEDIA_FOLLOWUP, carrying its row; at READY the rows take their stamps and re-arm doubles nothing", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const hat = fake.product(f.a, { images: 2 });
    await switchOn(d);
    await untilCopied(d);
    const link = await linkOf(f, hat.id);
    const polls = await prisma.syncJob.findMany({
      where: { linkId: link.id, operation: "MEDIA_FOLLOWUP" },
    });
    const media = await rows(link.id);
    expect(polls).toHaveLength(2);
    for (const poll of polls)
      expect(poll.payload).toMatchObject({
        kind: "pass",
        side: "B",
        rowId: expect.any(String),
        gid: expect.any(String),
      });
    expect(polls.map((poll) => (poll.payload as { rowId: string }).rowId).sort()).toEqual(
      media.map((row) => row.id).sort(),
    );
    // While they poll, re-arm sees each row's live poll and queues nothing.
    expect(await rearmMediaFollowups(await databaseNow())).toBe(0);
    await d.run(10 * MINUTE, async () =>
      (await rows(link.id)).every((row) => row.state === "ACTIVE"),
    );
    const done = await rows(link.id);
    const copy = (await copyOf(f, hat.id))!;
    expect(done.map((row) => row.gidB).sort()).toEqual(copy.media.map((m) => m.id).sort());
    for (const row of done) {
      expect(row.stampA).toEqual(row.stampB);
      expect(row.altA).toBe(row.altB);
    }
    expect(
      await prisma.syncConflict.count({
        where: { workspaceId: f.workspaceId, code: { in: ["MEDIA_PAIRING", "MEDIA_FAILED"] } },
      }),
    ).toBe(0);
  });

  it("a copy's image that turns READY as another picture than the one it was paired with holds MEDIA_PAIRING; the product stays ACTIVE", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const hat = fake.product(f.a, { images: 2 });
    // The copy's two files come back in the other order: each URL names the other's token.
    copyHooks.effect = (point) => {
      if (point !== "committed") return;
      const copy = fake.products(f.b)[0];
      [copy.media[0].url, copy.media[1].url] = [copy.media[1].url, copy.media[0].url];
    };
    await switchOn(d);
    await untilCopied(d);
    const link = await linkOf(f, hat.id);
    await d.run(10 * MINUTE, async () =>
      (await rows(link.id)).every((row) => row.state !== "ADDING"),
    );
    expect((await rows(link.id)).map((row) => [row.state, row.lastErrorCode])).toEqual([
      ["FAILED", "MEDIA_PAIRING"],
      ["FAILED", "MEDIA_PAIRING"],
    ]);
    expect(
      await prisma.syncConflict.count({
        where: { workspaceId: f.workspaceId, code: "MEDIA_PAIRING", status: "OPEN", resourceId: link.id },
      }),
    ).toBe(2);
    expect((await linkOf(f, hat.id)).state).toBe("ACTIVE");
  });

  it("a create's variant image is not written back to the origin: both variant bases take the image's row", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const hat = fake.product(f.a, { images: 2, variants: [{}, {}] });
    hat.variants[0].mediaId = hat.media[1].id;
    await switchOn(d);
    await untilCopied(d);
    const link = await linkOf(f, hat.id);
    const copy = (await copyOf(f, hat.id))!;
    await settled(d, f.b, copy.id, link.id);
    const shown = (await rows(link.id)).find((row) => row.gidA === hat.media[1].id)!;
    const variants = await prisma.variantMapping.findMany({ where: { productMappingId: link.id } });
    const withImage = variants.find((v) => v.sourceVariantGid === hat.variants[0].id)!;
    const without = variants.find((v) => v.sourceVariantGid === hat.variants[1].id)!;
    expect(withImage.baseA).toMatchObject({ mediaLinkId: shown.id, options: expect.any(Array) });
    expect(withImage.baseB).toMatchObject({ mediaLinkId: shown.id });
    expect(without.baseA).toMatchObject({ mediaLinkId: null });
    expect(without.baseB).toMatchObject({ mediaLinkId: null });
    // The copy's variant shows the copied image.
    expect(copy.variants.find((v) => v.options[0][1] === "S")!.mediaId).toBe(shown.gidB);
    await fake.deliverProduct(f.a, fake.get(f.a, hat.id)!);
    await fake.deliverProduct(f.b, fake.get(f.b, copy.id)!);
    await d.run(5 * MINUTE);
    expect(
      await prisma.syncJob.count({
        where: { linkId: link.id, operation: "PRODUCT_PASS", status: "SUCCEEDED" },
      }),
    ).toBeGreaterThan(0);
    expect(writes()).toEqual([]);
  });

  it("an image not READY at copy time is not sent, and the first pass after it is READY adds it as new, once", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const hat = fake.product(f.a, { images: 2 });
    hat.media[1].status = "PROCESSING";
    await switchOn(d);
    await untilCopied(d);
    const link = await linkOf(f, hat.id);
    const copy = (await copyOf(f, hat.id))!;
    expect(copy.media).toHaveLength(1);
    await settled(d, f.b, copy.id, link.id);
    expect(await rows(link.id)).toHaveLength(1);
    // The origin's image becomes READY; its product's next delivery starts a pass.
    hat.media[1].status = "READY";
    hat.updatedAt = fake.now();
    await fake.deliverProduct(f.a, hat);
    await d.run(10 * MINUTE, async () =>
      (await rows(link.id)).length === 2 &&
      (await rows(link.id)).every((row) => row.state === "ACTIVE"),
    );
    const adds = writes(f.b).filter((call) => call.operation === "SyncPilotProductFields");
    expect(adds).toHaveLength(1);
    expect(adds[0].variables.media).toMatchObject([{ originalSource: hat.media[1].url }]);
    expect(fake.get(f.b, copy.id)!.media).toHaveLength(2);
    expect(writes(f.a)).toEqual([]);
  });
});
