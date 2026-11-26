import { Prisma, type MediaLink, type ProductMapping, type StorePair } from "@prisma/client";
import { z } from "zod";
import prisma from "../db.server";
import { DomainError } from "../domain/guards";
import { isImage, isReady, stampOf, type MediaNode } from "../domain/image-merge";
import { MEDIA_STATUS_QUERY } from "../domain/product-operations";
import { otherSide, productSides, shopOfSide, type Side } from "../domain/sides";
import type { Actor } from "./authorization.server";
import { imageOrder, queueFollowup, readImages } from "./image-pass.server";
import { markDirty } from "./intake.server";
import { audit, ownerPair } from "./pair-controls.server";
import { shopifyRequest } from "./shopify-client.server";

/**
 * The owner's choices on image rows in Needs a look (WPAS-v2 section 9's table,
 * 5.2 step i): MEDIA_PAIRING takes Pair by position or Skip, MEDIA_FAILED takes Retry.
 * Owner only, audited, workspace scoped. Reads of Shopify happen outside the
 * transaction that applies the choice, which re-checks the row is still open.
 */
type Tx = Prisma.TransactionClient;
const conflictInput = z.object({ conflictId: z.string().min(1).max(100) }).strict();
const actorKey = (actor: Actor) => `${actor.shop}:${actor.userId}`;
const SIDES = ["A", "B"] as const;
const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const gidOf = (row: MediaLink, side: Side) => (side === "A" ? row.gidA : row.gidB);
const sideOf = (value: unknown): Side | null =>
  value === "A" || value === "B" ? value : null;
const notFound = () => new DomainError("CONFLICT_NOT_FOUND", "Not found.", 404);

/** The open image row of this workspace's pair, its link, and the image row it names. */
async function openImageRow(tx: Tx, actor: Actor, conflictId: string, codes: string[]) {
  const context = await ownerPair(actor, tx);
  const conflict = await tx.syncConflict.findFirst({
    where: { id: conflictId, workspaceId: context.workspaceId },
  });
  if (!conflict || !conflict.resourceId) throw notFound();
  if (conflict.status !== "OPEN" || !codes.includes(conflict.code))
    throw new DomainError("ACTION_INVALID", "That choice does not apply to this item.", 409);
  const link = await tx.productMapping.findFirst({
    where: { id: conflict.resourceId, workspaceId: context.workspaceId },
  });
  const shops = [context.pair.sourceShop, context.pair.targetShop];
  if (!link || !shops.includes(link.sourceShopDomain) || !shops.includes(link.targetShopDomain))
    throw notFound();
  const row = conflict.field
    ? await tx.mediaLink.findFirst({ where: { id: conflict.field, productMappingId: link.id } })
    : null;
  return { ...context, conflict, link, row, details: asObject(conflict.details) };
}

async function dirtyBoth(tx: Tx, link: ProductMapping, pair: StorePair, now: Date) {
  const sides = productSides(link, pair);
  for (const side of SIDES) {
    const gid = sides[side].productGid;
    if (gid)
      await markDirty(
        tx,
        {
          workspaceId: link.workspaceId,
          shopDomain: shopOfSide(pair, side),
          gid,
          productMappingId: link.id,
          immediate: true,
          source: "MEDIA",
        },
        now,
      );
  }
}

async function resolve(
  tx: Tx,
  actor: Actor,
  input: { conflictId: string; workspaceId: string; resolution: string; now: Date },
) {
  const { count } = await tx.syncConflict.updateMany({
    where: { id: input.conflictId, status: "OPEN" },
    data: {
      status: "RESOLVED",
      resolution: input.resolution,
      resolvedAt: input.now,
      resolvedBy: actorKey(actor),
    },
  });
  if (!count)
    throw new DomainError("ACTION_INVALID", "This item was answered meanwhile.", 409);
}

/**
 * Retry on MEDIA_FAILED: an image that failed or timed out is polled again from now
 * (5.2 step i), its row back to ADDING; one whose file is gone from its store, after a
 * removal, loses its row, so the next pass adds the image again as new.
 */
export async function retryMedia(actor: Actor, input: unknown) {
  const { conflictId } = conflictInput.parse(input);
  return prisma.$transaction(async (tx) => {
    const found = await openImageRow(tx, actor, conflictId, ["MEDIA_FAILED"]);
    const { link, pair, row, details, now, workspaceId } = found;
    if (!row) throw notFound();
    const side = sideOf(details.side);
    const gid = side ? gidOf(row, side) : null;
    if (side && gid) {
      await tx.mediaLink.update({
        where: { id: row.id },
        data: { state: "ADDING", lastErrorCode: null },
      });
      await queueFollowup(
        tx,
        { link, pair, rowId: row.id, side, gid, trigger: { trigger: "owner", ownerAt: now } },
        now,
      );
    } else {
      await tx.mediaLink.delete({ where: { id: row.id } });
      await dirtyBoth(tx, link, pair, now);
    }
    await resolve(tx, actor, { conflictId, workspaceId, resolution: "RETRY", now });
    await audit(tx, actor, actor.shop, workspaceId, "MEDIA_RETRY", "MediaLink", row.id, {
      link: link.id,
      polled: !!(side && gid),
    });
    return { polled: !!(side && gid) };
  });
}

/**
 * Skip on MEDIA_PAIRING: the images stay in both stores and are not synced; their rows
 * are SKIPPED, so the image step lists them and never adds or removes them.
 */
export async function skipMedia(actor: Actor, input: unknown) {
  const { conflictId } = conflictInput.parse(input);
  return prisma.$transaction(async (tx) => {
    const { link, row, details, now, workspaceId } = await openImageRow(tx, actor, conflictId, [
      "MEDIA_PAIRING",
    ]);
    const ids = row ? [row.id] : await flaggedRows(tx, link.id, details);
    if (ids.length)
      await tx.mediaLink.updateMany({
        where: { id: { in: ids } },
        data: { state: "SKIPPED", lastErrorCode: "OWNER_SKIPPED" },
      });
    await resolve(tx, actor, { conflictId, workspaceId, resolution: "SKIP", now });
    await audit(tx, actor, actor.shop, workspaceId, "MEDIA_SKIPPED", "ProductMapping", link.id, {
      rows: ids,
    });
    return { skipped: ids.length };
  });
}

/** The SKIPPED rows a pass's MEDIA_PAIRING row flagged, by the GIDs it names. */
async function flaggedRows(tx: Tx, linkId: string, details: Record<string, unknown>) {
  const gids = [
    ...(Array.isArray(details.gids) ? details.gids : []),
    ...(typeof details.source === "string" ? [details.source] : []),
    ...(Array.isArray(details.others) ? details.others : []),
  ].filter((gid): gid is string => typeof gid === "string");
  if (!gids.length) return [];
  const rows = await tx.mediaLink.findMany({
    where: {
      productMappingId: linkId,
      state: "SKIPPED",
      OR: [{ gidA: { in: gids } }, { gidB: { in: gids } }],
    },
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

/**
 * Pair by position on MEDIA_PAIRING. A copy's row that turned READY as another picture
 * is accepted as paired, with the stamp read now. For images a pass could not tell
 * apart (the app's own, left unpaired), the flagged images on one side pair with the
 * other side's candidates in their stores' order, one for one; any left over stay
 * SKIPPED, and any a later pass paired meanwhile are left out. Each image must be READY.
 */
export async function pairMediaByPosition(actor: Actor, input: unknown) {
  const { conflictId } = conflictInput.parse(input);
  const found = await prisma.$transaction((tx) =>
    openImageRow(tx, actor, conflictId, ["MEDIA_PAIRING"]),
  );
  const { link, pair, row, details } = found;
  const notReady = () =>
    new DomainError(
      "MEDIA_PROCESSING",
      "An image is still processing in Shopify. Try again in a minute.",
      409,
    );
  const sides = productSides(link, pair);
  if (row) {
    // A copy's row: the side the copy made, which was polled.
    const side = sideOf(details.side) ?? (row.gidB && !row.stampB ? "B" : "A");
    const gid = gidOf(row, side);
    if (!gid) throw notFound();
    const body = await shopifyRequest<{ nodes: (MediaNode | null)[] }>(
      shopOfSide(pair, side),
      MEDIA_STATUS_QUERY,
      { ids: [gid] },
    );
    const node = body.nodes?.[0];
    if (!node || !isReady({ ...node, mediaContentType: "IMAGE" })) throw notReady();
    const stamp = stampOf({ ...node, mediaContentType: "IMAGE" });
    return prisma.$transaction(async (tx) => {
      const { now, workspaceId } = await openImageRow(tx, actor, conflictId, ["MEDIA_PAIRING"]);
      await tx.mediaLink.update({
        where: { id: row.id },
        data: {
          state: "ACTIVE",
          lastErrorCode: null,
          ...(side === "A"
            ? { stampA: stamp ?? Prisma.DbNull }
            : { stampB: stamp ?? Prisma.DbNull }),
        },
      });
      await dirtyBoth(tx, link, pair, now);
      await resolve(tx, actor, { conflictId, workspaceId, resolution: "PAIR_BY_POSITION", now });
      await audit(tx, actor, actor.shop, workspaceId, "MEDIA_PAIRED", "MediaLink", row.id, {
        link: link.id,
        side,
      });
      return { paired: 1 };
    });
  }
  const side = sideOf(details.side);
  if (!side) throw notFound();
  const other = otherSide(side);
  const flagged = (Array.isArray(details.gids) ? details.gids : []).filter(
    (gid): gid is string => typeof gid === "string",
  );
  const candidates = [
    ...(typeof details.source === "string" ? [details.source] : []),
    ...(Array.isArray(details.others) ? details.others : []),
  ].filter((gid): gid is string => typeof gid === "string");
  const read = async (s: Side) => {
    const gid = sides[s].productGid;
    const media = gid ? await readImages(shopOfSide(pair, s), gid) : null;
    if (!media) throw notFound();
    return media.filter(isImage);
  };
  const live = { [side]: await read(side), [other]: await read(other) } as Record<
    Side,
    MediaNode[]
  >;
  const inOrder = (s: Side, gids: string[]) =>
    imageOrder(live[s])
      .filter((gid) => gids.includes(gid))
      .map((gid) => live[s].find((node) => node.id === gid)!);
  const here = inOrder(side, flagged),
    there = inOrder(other, candidates);
  const onSide = (s: Side, nodes: MediaNode[]): Prisma.MediaLinkWhereInput => {
    const ids = nodes.map((node) => node.id);
    return s === "A" ? { gidA: { in: ids } } : { gidB: { in: ids } };
  };
  return prisma.$transaction(async (tx) => {
    const { now, workspaceId } = await openImageRow(tx, actor, conflictId, ["MEDIA_PAIRING"]);
    // An image a later pass paired since the row opened has a live row now: it is left
    // out. Every pass's fenced write locks the link's sides first (A, then B), so none
    // lands between this read and the rows below.
    await tx.$queryRaw`SELECT id FROM "LinkSide" WHERE "productMappingId" = ${link.id} ORDER BY side FOR UPDATE`;
    const taken = await tx.mediaLink.findMany({
      where: {
        productMappingId: link.id,
        state: { not: "SKIPPED" },
        OR: [onSide(side, here), onSide(other, there)],
      },
    });
    const free = (s: Side, nodes: MediaNode[]) =>
      nodes.filter((node) => !taken.some((row) => gidOf(row, s) === node.id));
    const mine = free(side, here),
      theirs = free(other, there);
    const count = Math.min(mine.length, theirs.length);
    if (!count) throw new DomainError("ACTION_INVALID", "No images left to pair here.", 409);
    if ([...mine.slice(0, count), ...theirs.slice(0, count)].some((node) => !isReady(node)))
      throw notReady();
    const pairs = Array.from({ length: count }, (_, at) => ({
      [side]: mine[at],
      [other]: theirs[at],
    })) as Record<Side, MediaNode>[];
    const gids = pairs.flatMap((p) => [p.A.id, p.B.id]);
    // The SKIPPED rows that listed these images give way to one row per pair.
    await tx.mediaLink.deleteMany({
      where: {
        productMappingId: link.id,
        state: "SKIPPED",
        OR: [{ gidA: { in: gids } }, { gidB: { in: gids } }],
      },
    });
    for (const p of pairs)
      await tx.mediaLink.create({
        data: {
          productMappingId: link.id,
          gidA: p.A.id,
          gidB: p.B.id,
          state: "ACTIVE",
          mediaType: "IMAGE",
          altA: p.A.alt ?? "",
          altB: p.B.alt ?? "",
          stampA: stampOf(p.A) ?? Prisma.DbNull,
          stampB: stampOf(p.B) ?? Prisma.DbNull,
        },
      });
    await dirtyBoth(tx, link, pair, now);
    await resolve(tx, actor, { conflictId, workspaceId, resolution: "PAIR_BY_POSITION", now });
    await audit(tx, actor, actor.shop, workspaceId, "MEDIA_PAIRED", "ProductMapping", link.id, {
      pairs: pairs.map((p) => ({ A: p.A.id, B: p.B.id })),
    });
    return { paired: count };
  });
}

