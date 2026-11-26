import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../app/db.server";
import { gid, linkedProduct, syncingPair, type Pair } from "./two-way-fixtures";

/**
 * The dashboard wired to packages 5, 6 and 7 (WPAS-v2 sections 9 and 11): Needs a look
 * offers each new row's choices, the image choices of section 9's table do what they
 * say, and every new owner action is the owner's of this workspace only. The Shopify
 * reads here (an image's status, and a product's media, for Pair by position) are
 * answered below.
 */
const media = vi.hoisted(() => ({
  nodes: new Map<string, Record<string, unknown>>(),
  products: new Map<string, Record<string, unknown>[]>(),
}));
vi.mock("../../app/services/shopify-client.server", () => ({
  shopifyRequest: async (
    _shop: string,
    document: string,
    variables: { ids?: string[]; id?: string },
  ) => {
    if (document.includes("query SyncPilotMediaStatus"))
      return { nodes: (variables.ids ?? []).map((id) => media.nodes.get(id) ?? null) };
    if (document.includes("query SyncPilotProductMedia")) {
      const nodes = media.products.get(variables.id ?? "");
      return {
        product: nodes
          ? { id: variables.id, media: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } }
          : null,
      };
    }
    throw new Error("No other Shopify call is expected here");
  },
  budgetBelowHalf: () => false,
}));
import { getDashboard, getNeedsALook } from "../../app/services/dashboard.server";
import {
  approveDeleteDirection,
  letDeletesThrough,
  restoreHeldDeletes,
  withdrawDeleteDirection,
} from "../../app/services/delete-flow.server";
import {
  pairMediaByPosition,
  retryMedia,
  skipMedia,
} from "../../app/services/media-actions.server";
import { useStoreStructure } from "../../app/services/variant-pass.server";

const owner = (f: Pair) => ({ shop: f.a, userId: "101", role: "OWNER" as const });
const staff = (f: Pair) => ({ shop: f.a, userId: "909", role: "VIEWER" as const });
const intents = (row?: { actions: { intent: string }[] }) =>
  row?.actions.map((action) => action.intent) ?? [];
const conflict = (f: Pair, code: string, resourceId: string, extra: object = {}) =>
  prisma.syncConflict.create({
    data: { workspaceId: f.workspaceId, code, resourceId, details: {}, ...extra },
  });
const imageRow = (linkId: string, data: object) =>
  prisma.mediaLink.create({
    data: { productMappingId: linkId, mediaType: "IMAGE", ...data },
  });
/** An image node as SyncPilotProductMedia returns it, READY unless told otherwise. */
const picture = (n: number, extra: object = {}) => ({
  id: gid("MediaImage", n),
  alt: `Picture ${n}`,
  mediaContentType: "IMAGE",
  status: "READY",
  image: { url: `https://cdn.example.invalid/${n}.jpg`, width: 800 + n, height: 600 },
  originalSource: { fileSize: 1000 + n },
  ...extra,
});
const stampOfPicture = (n: number) => ({ width: 800 + n, height: 600, fileSize: 1000 + n });
/**
 * What a pass writes for images it could not tell apart (image-pass saveBook): a SKIPPED
 * row per image, flagged on `side` and listed on the other, and one MEDIA_PAIRING row
 * with no `field` naming them.
 */
async function passFlag(
  f: Pair,
  linkId: string,
  flag: { side: "A" | "B"; gids: string[]; source?: string; others?: string[] },
) {
  const other = flag.side === "A" ? "B" : "A";
  const listed = [
    ...flag.gids.map((id) => [flag.side, id] as const),
    ...[...(flag.source ? [flag.source] : []), ...(flag.others ?? [])].map((id) => [other, id] as const),
  ];
  for (const [side, id] of listed)
    await imageRow(linkId, {
      [side === "A" ? "gidA" : "gidB"]: id,
      state: "SKIPPED",
      lastErrorCode: "APP_OWN_UNPAIRED",
    });
  return conflict(f, "MEDIA_PAIRING", linkId, {
    details: {
      link: linkId,
      side: flag.side,
      gids: flag.gids,
      source: flag.source ?? null,
      others: flag.others ?? [],
    },
  });
}
const rowsOf = (linkId: string) =>
  prisma.mediaLink.findMany({ where: { productMappingId: linkId }, orderBy: [{ gidA: "asc" }, { gidB: "asc" }] });

describe.skipIf(!process.env.TEST_DATABASE_URL)("the dashboard wired to packages 5, 6 and 7", () => {
  beforeEach(() => {
    media.nodes.clear();
    media.products.clear();
  });
  afterAll(() => prisma.$disconnect());

  it("offers each new row's choices: options, images, held variants and deletes, and Keep it never for a stray", async () => {
    const f = await syncingPair();
    const structure = await linkedProduct(f);
    await conflict(f, "STRUCTURE_HOLD", structure.link.id);
    const images = await linkedProduct(f);
    const failed = await imageRow(images.link.id, { gidA: gid("MediaImage", 1), state: "FAILED" });
    await conflict(f, "MEDIA_PAIRING", images.link.id, { field: failed.id });
    await conflict(f, "MEDIA_FAILED", images.link.id, {
      field: failed.id,
      details: { side: "B", code: "IMAGE_DOWNLOAD_FAILURE" },
    });
    const variant = await linkedProduct(f);
    await prisma.variantMapping.update({
      where: { id: variant.variants[0].id },
      data: { state: "DELETE_HELD", lastCopy: { removedSide: "A" } },
    });
    const held = await linkedProduct(f, { state: "DELETE_HELD" });
    await prisma.productMapping.update({ where: { id: held.link.id }, data: { deletedSide: "B" } });
    const stray = await linkedProduct(f, { state: "DELETE_HELD" });
    await prisma.productMapping.update({ where: { id: stray.link.id }, data: { deletedSide: "A" } });
    const waiting = await linkedProduct(f, { state: "DELETE_WAIT" });
    const strayWaiting = await linkedProduct(f, { state: "DELETE_WAIT" });
    for (const [link, isStray, side] of [
      [stray.link, true, "A"],
      [waiting.link, false, "A"],
      [strayWaiting.link, true, "B"],
    ] as const) {
      await prisma.productMapping.update({
        where: { id: link.id },
        data: { deletedSide: side, deleteDueAt: new Date(Date.now() + 60_000) },
      });
      await prisma.productArchive.create({
        data: {
          workspaceId: f.workspaceId,
          productMappingId: link.id,
          linkKey: link.linkKey,
          deletedFromShop: side === "A" ? f.a : f.b,
          seenAt: new Date(),
          status: "WAITING",
          lastCopy: isStray ? { source: "BASES", stray: true } : { source: "BASES" },
        },
      });
    }
    const { rows } = await getNeedsALook(owner(f));
    const of = (code: string) => rows.filter((row) => row.code === code);
    expect(intents(of("STRUCTURE_HOLD")[0])).toEqual(["structure-use", "structure-use"]);
    expect(of("STRUCTURE_HOLD")[0].actions.map((a) => a.fields)).toEqual([
      { linkId: structure.link.id, use: "A" },
      { linkId: structure.link.id, use: "B" },
    ]);
    expect(intents(of("MEDIA_PAIRING")[0])).toEqual(["media-pair", "media-skip"]);
    expect(intents(of("MEDIA_FAILED")[0])).toEqual(["media-retry"]);
    expect(intents(of("DELETE_HELD_VARIANT")[0])).toEqual(["variant-delete-now", "variant-keep"]);
    expect(of("DELETE_HELD_VARIANT")[0].actions[0].fields).toEqual({ rowId: variant.variants[0].id });
    const byLink = (id: string) => of("DELETE_HELD_LINK").find((row) => row.id === `link:${id}`);
    expect(intents(byLink(held.link.id))).toEqual(["delete-now", "keep-it"]);
    expect(intents(byLink(stray.link.id))).toEqual(["delete-now"]);
    const dashboard = await getDashboard(owner(f));
    if (!dashboard.paired) throw new Error("paired");
    const waits = new Map(dashboard.waitingToDelete.map((item) => [item.linkId, item.canKeep]));
    expect(waits.get(waiting.link.id)).toBe(true);
    expect(waits.get(strayWaiting.link.id)).toBe(false);
  });

  it("Retry on MEDIA_FAILED polls the image again, with its row; one whose file is gone loses its row for the next pass", async () => {
    const f = await syncingPair();
    const { link } = await linkedProduct(f);
    const polled = await imageRow(link.id, {
      gidA: gid("MediaImage", 11),
      gidB: gid("MediaImage", 12),
      state: "FAILED",
      lastErrorCode: "TIMEOUT",
    });
    const row = await conflict(f, "MEDIA_FAILED", link.id, {
      field: polled.id,
      details: { side: "B", code: "TIMEOUT" },
    });
    await expect(retryMedia(staff(f), { conflictId: row.id })).rejects.toBeTruthy();
    await retryMedia(owner(f), { conflictId: row.id });
    expect(await prisma.mediaLink.findUniqueOrThrow({ where: { id: polled.id } })).toMatchObject({
      state: "ADDING",
      lastErrorCode: null,
    });
    expect(
      await prisma.syncJob.findFirstOrThrow({ where: { linkId: link.id, operation: "MEDIA_FOLLOWUP" } }),
    ).toMatchObject({ payload: { kind: "pass", rowId: polled.id, side: "B", gid: gid("MediaImage", 12) } });
    expect(await prisma.syncConflict.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      status: "RESOLVED",
      resolution: "RETRY",
    });
    // Answered once: a second Retry is refused.
    await expect(retryMedia(owner(f), { conflictId: row.id })).rejects.toMatchObject({ status: 409 });
    const gone = await imageRow(link.id, { gidA: gid("MediaImage", 13), state: "FAILED" });
    const second = await conflict(f, "MEDIA_FAILED", link.id, {
      field: gone.id,
      details: { side: "B", code: "INVALID_FAILED_MEDIA_STATE" },
    });
    expect(await retryMedia(owner(f), { conflictId: second.id })).toEqual({ polled: false });
    expect(await prisma.mediaLink.findUnique({ where: { id: gone.id } })).toBeNull();
  });

  it("Pair by position accepts a copy's row with the stamp read now; Skip leaves images unsynced", async () => {
    const f = await syncingPair();
    const { link } = await linkedProduct(f);
    const copyRow = await imageRow(link.id, {
      gidA: gid("MediaImage", 21),
      gidB: gid("MediaImage", 22),
      state: "FAILED",
      lastErrorCode: "MEDIA_PAIRING",
      stampA: { width: 800, height: 600, fileSize: 1000 },
    });
    const pairing = await conflict(f, "MEDIA_PAIRING", link.id, {
      field: copyRow.id,
      details: { side: "B" },
    });
    media.nodes.set(gid("MediaImage", 22), {
      id: gid("MediaImage", 22),
      status: "PROCESSING",
      image: null,
    });
    await expect(pairMediaByPosition(owner(f), { conflictId: pairing.id })).rejects.toMatchObject({
      code: "MEDIA_PROCESSING",
    });
    media.nodes.set(gid("MediaImage", 22), {
      id: gid("MediaImage", 22),
      status: "READY",
      alt: "",
      image: { url: "https://cdn.example.invalid/a.jpg", width: 801, height: 600 },
      originalSource: { fileSize: 1001 },
    });
    await pairMediaByPosition(owner(f), { conflictId: pairing.id });
    expect(await prisma.mediaLink.findUniqueOrThrow({ where: { id: copyRow.id } })).toMatchObject({
      state: "ACTIVE",
      lastErrorCode: null,
      stampB: { width: 801, height: 600, fileSize: 1001 },
    });
    expect(
      await prisma.dirtyResource.count({ where: { productMappingId: link.id, source: "MEDIA" } }),
    ).toBe(2);
    const other = await imageRow(link.id, {
      gidA: gid("MediaImage", 23),
      gidB: gid("MediaImage", 24),
      state: "FAILED",
      lastErrorCode: "MEDIA_PAIRING",
    });
    const skipped = await conflict(f, "MEDIA_PAIRING", link.id, { field: other.id, details: { side: "B" } });
    expect(await skipMedia(owner(f), { conflictId: skipped.id })).toEqual({ skipped: 1 });
    expect(await prisma.mediaLink.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({
      state: "SKIPPED",
      lastErrorCode: "OWNER_SKIPPED",
    });
    expect(await prisma.syncConflict.findUniqueOrThrow({ where: { id: skipped.id } })).toMatchObject({
      status: "RESOLVED",
      resolution: "SKIP",
    });
  });

  it("Pair by position on a pass's row pairs the flagged images with the other side's in each store's order, one for one; the rest stay SKIPPED", async () => {
    const f = await syncingPair();
    const { link, productA, productB } = await linkedProduct(f);
    const img = (n: number) => gid("MediaImage", n);
    // A and B already share one picture; the pass flagged B's 51, 52 and 53 and listed A's 61 and 62.
    await imageRow(link.id, { gidA: img(60), gidB: img(50), state: "ACTIVE" });
    await imageRow(link.id, { gidB: gid("Video", 59), state: "SKIPPED", mediaType: "VIDEO" });
    const row = await passFlag(f, link.id, {
      side: "B",
      gids: [img(53), img(51), img(52)],
      others: [img(61), img(62)],
    });
    // The stores' order, not the row's: B holds 52 before 51, A holds 62 before 61.
    media.products.set(productB, [
      picture(50),
      picture(52),
      { id: gid("Video", 59), mediaContentType: "VIDEO", status: "READY" },
      picture(51, { alt: null }),
      picture(53),
    ]);
    media.products.set(productA, [picture(60), picture(62), picture(61)]);
    await expect(pairMediaByPosition(staff(f), { conflictId: row.id })).rejects.toBeTruthy();
    expect(await pairMediaByPosition(owner(f), { conflictId: row.id })).toEqual({ paired: 2 });
    const rows = await rowsOf(link.id);
    const of = (a: string | null, b: string | null) =>
      rows.filter((r) => r.gidA === a && r.gidB === b);
    expect(rows).toHaveLength(5);
    expect(of(img(62), img(52))).toEqual([
      expect.objectContaining({
        state: "ACTIVE",
        mediaType: "IMAGE",
        lastErrorCode: null,
        altA: "Picture 62",
        altB: "Picture 52",
        stampA: stampOfPicture(62),
        stampB: stampOfPicture(52),
      }),
    ]);
    expect(of(img(61), img(51))).toEqual([
      expect.objectContaining({
        state: "ACTIVE",
        altA: "Picture 61",
        altB: "",
        stampA: stampOfPicture(61),
        stampB: stampOfPicture(51),
      }),
    ]);
    // The leftover keeps its SKIPPED row; the rows of other media are untouched.
    expect(of(null, img(53))).toEqual([
      expect.objectContaining({ state: "SKIPPED", lastErrorCode: "APP_OWN_UNPAIRED" }),
    ]);
    expect(of(img(60), img(50))).toEqual([expect.objectContaining({ state: "ACTIVE" })]);
    expect(of(null, gid("Video", 59))).toEqual([expect.objectContaining({ state: "SKIPPED" })]);
    expect(await prisma.syncConflict.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      status: "RESOLVED",
      resolution: "PAIR_BY_POSITION",
      resolvedBy: `${f.a}:101`,
    });
    expect(
      await prisma.auditEvent.findMany({ where: { workspaceId: f.workspaceId, action: "MEDIA_PAIRED" } }),
    ).toEqual([
      expect.objectContaining({
        actor: `${f.a}:101`,
        resourceType: "ProductMapping",
        resourceId: link.id,
        details: {
          pairs: [
            { A: img(62), B: img(52) },
            { A: img(61), B: img(51) },
          ],
        },
      }),
    ]);
    const dirty = await prisma.dirtyResource.findMany({
      where: { productMappingId: link.id, source: "MEDIA" },
      orderBy: { shopDomain: "asc" },
    });
    expect(dirty.map((d) => [d.shopDomain, d.gid])).toEqual([
      [f.a, productA],
      [f.b, productB],
    ]);
    // Answered once: a second press is refused.
    await expect(pairMediaByPosition(owner(f), { conflictId: row.id })).rejects.toMatchObject({
      code: "ACTION_INVALID",
      status: 409,
    });
  });

  it("Pair by position on a pass's row refuses while an image to pair is not READY, and writes nothing", async () => {
    const f = await syncingPair();
    const { link, productA, productB } = await linkedProduct(f);
    const img = (n: number) => gid("MediaImage", n);
    const row = await passFlag(f, link.id, { side: "A", gids: [img(71), img(72)], source: img(81) });
    media.products.set(productA, [picture(71), picture(72)]);
    media.products.set(productB, [picture(81, { status: "PROCESSING", image: null })]);
    const before = await rowsOf(link.id);
    await expect(pairMediaByPosition(owner(f), { conflictId: row.id })).rejects.toMatchObject({
      code: "MEDIA_PROCESSING",
      status: 409,
    });
    expect(await rowsOf(link.id)).toEqual(before);
    expect(await prisma.syncConflict.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      status: "OPEN",
      resolution: null,
    });
    expect(await prisma.auditEvent.count({ where: { workspaceId: f.workspaceId, action: "MEDIA_PAIRED" } })).toBe(0);
    expect(await prisma.dirtyResource.count({ where: { productMappingId: link.id } })).toBe(0);
    // Once READY, the same row pairs: A's first flagged image with B's source.
    media.products.set(productB, [picture(81)]);
    expect(await pairMediaByPosition(owner(f), { conflictId: row.id })).toEqual({ paired: 1 });
    const rows = await rowsOf(link.id);
    expect(rows.map((r) => [r.gidA, r.gidB, r.state])).toEqual([
      [img(71), img(81), "ACTIVE"],
      [img(72), null, "SKIPPED"],
    ]);
  });

  it("Pair by position on a pass's row leaves out images a later pass paired meanwhile, and pairs the rest", async () => {
    const f = await syncingPair();
    const { link, productA, productB } = await linkedProduct(f);
    const img = (n: number) => gid("MediaImage", n);
    const row = await passFlag(f, link.id, {
      side: "B",
      gids: [img(91), img(92), img(93)],
      others: [img(101), img(102), img(103)],
    });
    // Since the row opened, a pass paired B's 91 with A's 101 and is adding A's 102 to B
    // as 99: those images now have live rows in place of their SKIPPED ones.
    await prisma.mediaLink.deleteMany({
      where: { productMappingId: link.id, OR: [{ gidB: img(91) }, { gidA: { in: [img(101), img(102)] } }] },
    });
    await imageRow(link.id, { gidA: img(101), gidB: img(91), state: "ACTIVE" });
    await imageRow(link.id, { gidA: img(102), gidB: img(99), state: "ADDING" });
    media.products.set(productB, [
      picture(91),
      picture(92),
      picture(93),
      picture(99, { status: "PROCESSING", image: null }),
    ]);
    media.products.set(productA, [picture(101), picture(102), picture(103)]);
    expect(await pairMediaByPosition(owner(f), { conflictId: row.id })).toEqual({ paired: 1 });
    const rows = await rowsOf(link.id);
    expect(rows.map((r) => [r.gidA, r.gidB, r.state])).toEqual([
      [img(101), img(91), "ACTIVE"],
      [img(102), img(99), "ADDING"],
      [img(103), img(92), "ACTIVE"],
      [null, img(93), "SKIPPED"],
    ]);
    expect(await prisma.syncConflict.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      status: "RESOLVED",
      resolution: "PAIR_BY_POSITION",
    });
    expect(
      await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: f.workspaceId, action: "MEDIA_PAIRED" } }),
    ).toMatchObject({ details: { pairs: [{ A: img(103), B: img(92) }] } });
  });

  it("Pair by position on a pass's row with every flagged image paired meanwhile has none left to pair, and writes nothing", async () => {
    const f = await syncingPair();
    const { link, productA, productB } = await linkedProduct(f);
    const img = (n: number) => gid("MediaImage", n);
    const row = await passFlag(f, link.id, { side: "B", gids: [img(111)], source: img(121) });
    // A pass paired B's 111 with A's 122, which the row never listed.
    await prisma.mediaLink.deleteMany({ where: { productMappingId: link.id, gidB: img(111) } });
    await imageRow(link.id, { gidA: img(122), gidB: img(111), state: "ACTIVE" });
    media.products.set(productB, [picture(111)]);
    media.products.set(productA, [picture(121), picture(122)]);
    const before = await rowsOf(link.id);
    await expect(pairMediaByPosition(owner(f), { conflictId: row.id })).rejects.toMatchObject({
      code: "ACTION_INVALID",
      status: 409,
      message: "No images left to pair here.",
    });
    expect(await rowsOf(link.id)).toEqual(before);
    expect(await prisma.syncConflict.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      status: "OPEN",
    });
    expect(await prisma.auditEvent.count({ where: { workspaceId: f.workspaceId, action: "MEDIA_PAIRED" } })).toBe(0);
  });

  it("every new owner action is this workspace's owner's: another workspace's rows are not found, staff are refused, and nothing of the other workspace moves", async () => {
    const f = await syncingPair();
    const other = await syncingPair();
    const { link } = await linkedProduct(other);
    const row = await imageRow(link.id, { gidB: gid("MediaImage", 31), state: "FAILED" });
    const theirs = await conflict(other, "MEDIA_FAILED", link.id, {
      field: row.id,
      details: { side: "B" },
    });
    const theirPairing = await conflict(other, "MEDIA_PAIRING", link.id, { field: row.id });
    for (const action of [retryMedia, skipMedia, pairMediaByPosition])
      await expect(action(owner(f), { conflictId: theirs.id })).rejects.toMatchObject({
        status: expect.any(Number),
      });
    await expect(skipMedia(owner(f), { conflictId: theirPairing.id })).rejects.toMatchObject({
      status: 404,
    });
    await expect(pairMediaByPosition(owner(f), { conflictId: theirPairing.id })).rejects.toMatchObject({
      status: 404,
    });
    await expect(retryMedia(owner(f), { conflictId: theirs.id })).rejects.toMatchObject({ status: 404 });
    await prisma.syncConflict.create({
      data: { workspaceId: other.workspaceId, code: "STRUCTURE_HOLD", resourceId: link.id, details: {} },
    });
    await expect(useStoreStructure(owner(f), { linkId: link.id, use: "A" })).rejects.toMatchObject({
      status: 404,
    });
    // The delete directions: owner only, and only this pair's.
    await expect(approveDeleteDirection(staff(f), { direction: "A_TO_B" })).rejects.toBeTruthy();
    await approveDeleteDirection(owner(f), { direction: "A_TO_B" });
    const mine = await prisma.pairAutomation.findUniqueOrThrow({ where: { id: f.automation!.id } });
    const theirsAutomation = await prisma.pairAutomation.findUniqueOrThrow({
      where: { id: other.automation!.id },
    });
    expect(mine.deleteAtoB).toMatchObject({ by: `${f.a}:101` });
    expect(theirsAutomation.deleteAtoB).toBeNull();
    await expect(withdrawDeleteDirection(staff(f), { direction: "A_TO_B" })).rejects.toBeTruthy();
    await withdrawDeleteDirection(owner(f), { direction: "A_TO_B" });
    expect(
      (await prisma.pairAutomation.findUniqueOrThrow({ where: { id: f.automation!.id } })).deleteAtoB,
    ).toBeNull();
    // A deletes stop is this pair's own: another pair's hold is neither let through nor restored.
    await prisma.pairAutomation.update({
      where: { id: other.automation!.id },
      data: { holds: { "PRODUCT_DELETES:B": { held: true, since: new Date().toISOString() } } },
    });
    await expect(letDeletesThrough(owner(f), { side: "B" })).rejects.toMatchObject({ code: "NOT_HELD" });
    await expect(restoreHeldDeletes(owner(f), { side: "B" })).rejects.toMatchObject({ code: "NOT_HELD" });
    await expect(letDeletesThrough(staff(other), { side: "B" })).rejects.toBeTruthy();
    expect(
      (
        (await prisma.pairAutomation.findUniqueOrThrow({ where: { id: other.automation!.id } }))
          .holds as Record<string, { held: boolean }>
      )["PRODUCT_DELETES:B"].held,
    ).toBe(true);
  });
});
