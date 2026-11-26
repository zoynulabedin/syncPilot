import { randomUUID } from "node:crypto";
import { Prisma, type ProductMapping, type StorePair } from "@prisma/client";
import { DomainError } from "../domain/guards";
import {
  locationSides,
  otherSide,
  productSides,
  shopOfSide,
  variantSides,
  type Side,
} from "../domain/sides";
import { linkBases } from "../domain/product-merge";
import {
  fieldsRead,
  linkVariantBases,
  liveVariantOf,
  type VariantNode as FullVariantNode,
} from "../domain/variant-merge";
import type { StockRead } from "../domain/stock-sync";
import { SyncError } from "../domain/sync";
import {
  PRODUCT_VARIANTS_PAGE,
  PRODUCT_VARIANTS_QUERY,
  RESOURCES_QUERY,
} from "../domain/sync-operations";
import { imageOrder, linkImages, readImages, variantMediaOf } from "./image-pass.server";
import { readProductCore } from "./product-reads.server";
import { shopifyRequest } from "./shopify-client.server";
import {
  liveKeysOf,
  openSeedingKey,
  readStockLevels,
  retireKeys,
} from "./stock-lane.server";

type Tx = Prisma.TransactionClient;

/**
 * The stock half of the manual link (WPAS-v2 5.1 item 4 and 4.4): both products' variants
 * read live, each with its own store's token; variants paired by option values into
 * VariantMapping rows in pair orientation; and a SEEDING key for each paired, tracked
 * variant at each mapped location, with the owner's winner as X and the other store's
 * live number as `seedKnownOther`. The product half (package 3) writes one LinkSide per
 * side with its base, so the winner's fields cross at the next pass. No Shopify call is
 * made inside a transaction.
 */

export type LiveVariant = {
  id: string;
  selectedOptions: { name: string; value: string }[];
  inventoryItem: { id: string; tracked: boolean } | null;
};
type VariantPage = {
  product: {
    id: string;
    variants: {
      nodes: LiveVariant[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
};

/** Every variant of a product, in its own store; null when the product is gone. */
export async function readProductVariants(shop: string, productGid: string) {
  const variants: LiveVariant[] = [];
  let after: string | null = null;
  for (let page = 0; page < 100; page++) {
    const body: VariantPage = await shopifyRequest<VariantPage>(
      shop,
      PRODUCT_VARIANTS_QUERY,
      { id: productGid, first: PRODUCT_VARIANTS_PAGE, after },
    );
    if (!body.product) return null;
    if (body.product.id !== productGid)
      throw new SyncError(
        "PARTIAL_GRAPHQL_ERROR",
        "Shopify returned a different product than the one asked for.",
        true,
      );
    variants.push(...body.product.variants.nodes);
    const { hasNextPage, endCursor } = body.product.variants.pageInfo;
    if (!hasNextPage) return variants;
    after = endCursor;
  }
  throw new SyncError(
    "PARTIAL_GRAPHQL_ERROR",
    "Shopify kept returning pages of variants.",
    true,
  );
}

type VariantNode = LiveVariant & { product: { id: string } };
/** One variant in its own store, with its product; null when it is gone. */
export async function readVariant(shop: string, variantGid: string) {
  const { nodes } = await shopifyRequest<{ nodes: (VariantNode | null)[] }>(
    shop,
    RESOURCES_QUERY,
    { ids: [variantGid] },
  );
  const node = nodes?.[0];
  if (!node || node.id !== variantGid || !node.product) return null;
  return node;
}

/** Option values in order, names included: the identity a pair of variants shares. */
const optionKey = (variant: LiveVariant) =>
  JSON.stringify(
    variant.selectedOptions.map(({ name, value }) => [name, value]),
  );

/** Variants pair by option values; any left over go to the variant step (5.4). */
export function pairVariants(a: LiveVariant[], b: LiveVariant[]) {
  const byKey = new Map<string, LiveVariant[]>();
  for (const variant of b)
    byKey.set(optionKey(variant), [
      ...(byKey.get(optionKey(variant)) ?? []),
      variant,
    ]);
  const pairs: Record<Side, LiveVariant>[] = [];
  for (const variant of a) {
    const matches = byKey.get(optionKey(variant)) ?? [];
    // Two variants with one set of values cannot be told apart: neither pairs.
    if (
      matches.length === 1 &&
      a.filter((x) => optionKey(x) === optionKey(variant)).length === 1
    )
      pairs.push({ A: variant, B: matches[0] });
  }
  return pairs;
}

type Location = { id: string; A: string; B: string };
/** The pair's mapped locations, by side. */
export async function mappedLocations(
  db: Tx | Pick<Tx, "locationMapping">,
  workspaceId: string,
  pair: StorePair,
): Promise<Location[]> {
  const shops = [pair.sourceShop, pair.targetShop];
  const rows = await db.locationMapping.findMany({
    where: {
      workspaceId,
      sourceShopDomain: { in: shops },
      targetShopDomain: { in: shops },
    },
    orderBy: { createdAt: "asc" },
  });
  return rows
    .filter((row) => row.sourceShopDomain !== row.targetShopDomain)
    .map((row) => {
      const sides = locationSides(row, pair);
      return { id: row.id, A: sides.A.locationGid, B: sides.B.locationGid };
    });
}

const levelKey = (location: string, item: string) => `${location}|${item}`;
export type LiveLevels = Map<string, StockRead>;

/**
 * The other store's live number at every mapped location, for each paired variant that
 * both stores track: what `seedKnownOther` is taken from.
 */
export async function readOtherLevels(
  pair: StorePair,
  loser: Side,
  pairs: Record<Side, LiveVariant>[],
  locations: Location[],
): Promise<LiveLevels> {
  const levels: LiveLevels = new Map();
  const items = pairs
    .filter(({ A, B }) => A.inventoryItem?.tracked && B.inventoryItem?.tracked)
    .map((variants) => variants[loser].inventoryItem!.id);
  if (!items.length) return levels;
  for (const location of locations) {
    const reads = await readStockLevels(
      shopOfSide(pair, loser),
      location[loser],
      items,
    );
    for (const [item, read] of reads)
      levels.set(levelKey(location[loser], item), read);
  }
  return levels;
}

const REUSABLE = new Set(["UNLINKED", "ABANDONED"]);
/** Reasons that exclude a product for what it is; such a row is never reused. */
const NOT_A_KIND = new Set(["TRIAL", "LEFT_ALONE"]);
const describe = (state: string) => state.toLowerCase().replaceAll("_", " ");

/** A row can take this link when it is stopped or abandoned, or held or excluded with one GID. */
function reusable(link: ProductMapping) {
  if (REUSABLE.has(link.state)) return true;
  const oneGid = !link.sourceProductGid || !link.targetProductGid;
  if (link.state === "HELD") return oneGid;
  if (link.state === "EXCLUDED")
    return oneGid && !!link.holdReason && NOT_A_KIND.has(link.holdReason);
  return false;
}

/**
 * The row this link goes in: a new one, or a row of the pair already holding either
 * product when it can be reused. Any other state refuses, naming it.
 */
async function linkRow(
  tx: Tx,
  workspaceId: string,
  pair: StorePair,
  gids: Record<Side, string>,
  now: Date,
) {
  const shops = [pair.sourceShop, pair.targetShop];
  const holders = await tx.productMapping.findMany({
    where: {
      workspaceId,
      sourceShopDomain: { in: shops },
      targetShopDomain: { in: shops },
      OR: (["A", "B"] as const).flatMap((side) => [
        {
          sourceShopDomain: shopOfSide(pair, side),
          sourceProductGid: gids[side],
        },
        {
          targetShopDomain: shopOfSide(pair, side),
          targetProductGid: gids[side],
        },
      ]),
    },
  });
  const columns = {
    workspaceId,
    sourceShopDomain: pair.sourceShop,
    sourceProductGid: gids.A,
    targetShopDomain: pair.targetShop,
    targetProductGid: gids.B,
    verifiedAt: now,
    state: "ACTIVE",
    holdReason: null,
  };
  if (!holders.length)
    return tx.productMapping.create({
      data: { ...columns, linkKey: randomUUID(), createdBy: "MANUAL" },
    });
  const [holder, ...others] = holders;
  if (others.length || !reusable(holder))
    throw new DomainError(
      "MAPPING_COLLISION",
      `This product is already in a link that is ${holders
        .map((row) => describe(row.state))
        .join(" and ")}. Stop syncing it first, or link it from that row.`,
      409,
    );
  // A reused row starts clean: nothing of an earlier copy or delete is read again.
  // Retired GIDs stay retired, so a late delivery for a dead product never reaches
  // the new-product path; only the two products linked now leave the list.
  const linked = new Set<string>([gids.A, gids.B]);
  const stillRetired = (
    Array.isArray(holder.retiredGids) ? holder.retiredGids : []
  ).filter(
    (gid): gid is string => typeof gid === "string" && !linked.has(gid),
  );
  return tx.productMapping.update({
    where: { id: holder.id },
    data: {
      ...columns,
      copyStartedAt: null,
      copySentAt: null,
      firstCopyRunId: null,
      lastError: null,
      deleteDueAt: null,
      deletedSide: null,
      deleteGatesOpenAtSeen: null,
      retiredGids: stillRetired.length ? stillRetired : Prisma.DbNull,
    },
  });
}

type Paired = Record<Side, LiveVariant>;

/**
 * Variant rows for these pairs on this link, in pair orientation. A row that already
 * holds either variant is rebound and its keys retired, so the keys opened next follow
 * this link's winner; a row of another live link refuses. Then a SEEDING key for each
 * tracked pair at each mapped location.
 */
export async function linkVariants(
  tx: Tx,
  input: {
    workspaceId: string;
    pair: StorePair;
    link: ProductMapping;
    winner: Side;
    pairs: Paired[];
    levels: LiveLevels;
    locationsRead: Location[];
  },
  now: Date,
) {
  const { workspaceId, pair, link, winner } = input;
  const loser = otherSide(winner);
  const shops = [pair.sourceShop, pair.targetShop];
  const locations = await mappedLocations(tx, workspaceId, pair);
  const read = new Set(input.locationsRead.map((location) => location.id));
  let keys = 0;
  const rows: string[] = [];
  for (const variants of input.pairs) {
    const holders = await tx.variantMapping.findMany({
      where: {
        workspaceId,
        sourceShopDomain: { in: shops },
        targetShopDomain: { in: shops },
        OR: (["A", "B"] as const).flatMap((side) => [
          {
            sourceShopDomain: shopOfSide(pair, side),
            sourceVariantGid: variants[side].id,
          },
          {
            targetShopDomain: shopOfSide(pair, side),
            targetVariantGid: variants[side].id,
          },
        ]),
      },
      include: { productMapping: true },
      orderBy: { createdAt: "asc" },
    });
    for (const holder of holders)
      if (
        holder.productMappingId &&
        holder.productMappingId !== link.id &&
        holder.state !== "REMOVED" &&
        holder.productMapping &&
        !["UNLINKED", "ABANDONED", "DELETED"].includes(
          holder.productMapping.state,
        )
      )
        throw new DomainError(
          "MAPPING_COLLISION",
          "A variant of this product is already linked through another product.",
          409,
        );
    // Variant bases by the manual link's rule, in each store's own form (package 5).
    const nodes = {
      A: variants.A as unknown as FullVariantNode,
      B: variants.B as unknown as FullVariantNode,
    };
    const carried = fieldsRead(nodes.A).filter((field) =>
      fieldsRead(nodes.B).includes(field),
    );
    const bases = linkVariantBases(
      { A: liveVariantOf(nodes.A), B: liveVariantOf(nodes.B) },
      winner,
      carried,
    );
    const columns = {
      workspaceId,
      sourceShopDomain: pair.sourceShop,
      sourceVariantGid: variants.A.id,
      sourceInventoryGid: variants.A.inventoryItem?.id ?? null,
      targetShopDomain: pair.targetShop,
      targetVariantGid: variants.B.id,
      targetInventoryGid: variants.B.inventoryItem?.id ?? null,
      productMappingId: link.id,
      state: "ACTIVE",
      verifiedAt: now,
      baseA: bases.base.A as Prisma.InputJsonObject,
      baseB: bases.base.B as Prisma.InputJsonObject,
    };
    // A row in pair orientation holding either variant blocks this row's unique
    // indexes (VariantMapping_source_target_unique, VariantMapping_target_source_unique).
    const blocks = (row: (typeof holders)[number]) =>
      row.sourceShopDomain === pair.sourceShop &&
      row.targetShopDomain === pair.targetShop &&
      (row.sourceVariantGid === variants.A.id ||
        row.targetVariantGid === variants.B.id);
    // This link's own row is rebound; failing that, a blocking row no link ever held.
    const [keep, ...stale] = [
      ...holders.filter((row) => row.productMappingId === link.id),
      ...holders.filter((row) => !row.productMappingId && blocks(row)),
      ...holders.filter(
        (row) =>
          row.productMappingId !== link.id &&
          !(!row.productMappingId && blocks(row)),
      ),
    ];
    const reboundable =
      keep && (keep.productMappingId === link.id || !keep.productMappingId);
    if (keep && !reboundable) stale.unshift(keep);
    // Rows that held one of these variants and belong to no live link give it up: they
    // become REMOVED, keeping their last copy, and are deleted only where they would
    // otherwise block this row's unique indexes.
    if (stale.length) {
      await retireKeys(
        tx,
        await liveKeysOf(tx, { variantMappingIds: stale.map((row) => row.id) }),
        now,
      );
      const blocking = stale.filter(blocks).map((row) => row.id);
      if (blocking.length)
        await tx.variantMapping.deleteMany({ where: { id: { in: blocking } } });
      const kept = stale.filter((row) => !blocks(row)).map((row) => row.id);
      if (kept.length)
        await tx.variantMapping.updateMany({
          where: { id: { in: kept }, state: { not: "REMOVED" } },
          data: { state: "REMOVED" },
        });
    }
    let row;
    if (keep && reboundable) {
      await retireKeys(
        tx,
        await liveKeysOf(tx, { variantMappingIds: [keep.id] }),
        now,
      );
      row = await tx.variantMapping.update({
        where: { id: keep.id },
        data: columns,
      });
    } else row = await tx.variantMapping.create({ data: columns });
    rows.push(row.id);
    for (const overwrite of bases.overwrites)
      await tx.syncConflict.create({
        data: {
          workspaceId,
          code: "AUTO_OVERWRITE",
          status: "RESOLVED",
          resolvedAt: now,
          resolution: "OWNER_LINK",
          resourceId: link.id,
          field: overwrite.field,
          sourceValue: JSON.parse(JSON.stringify(overwrite.A ?? null)),
          targetValue: JSON.parse(JSON.stringify(overwrite.B ?? null)),
          details: { link: link.id, variant: row.id, winner, landed: null },
        },
      });
    if (
      !variants.A.inventoryItem?.tracked ||
      !variants.B.inventoryItem?.tracked
    )
      continue;
    for (const location of locations) {
      const other = read.has(location.id)
        ? input.levels.get(
            levelKey(location[loser], variants[loser].inventoryItem!.id),
          )
        : undefined;
      await openSeedingKey(
        tx,
        {
          workspaceId,
          storePairId: pair.id,
          variantMappingId: row.id,
          locationMappingId: location.id,
          seedSide: winner,
          // A non-value is never a zero: the seed then reads both stores itself.
          seedKnownOther: other?.kind === "VALUE" ? other.available : null,
          sides: {
            A: {
              shopDomain: pair.sourceShop,
              itemGid: variants.A.inventoryItem.id,
              locationGid: location.A,
            },
            B: {
              shopDomain: pair.targetShop,
              itemGid: variants.B.inventoryItem.id,
              locationGid: location.B,
            },
          },
        },
        now,
      );
      keys++;
    }
  }
  return { variants: rows.length, keys };
}

/** One side's product as the link transaction reads it: fields, tags, media and media order. */
async function readLinkedProduct(shop: string, gid: string) {
  // Package 6: the whole media list, for image pairing by stamp; the order is its images.
  const [core, media] = await Promise.all([
    readProductCore(shop, gid),
    readImages(shop, gid),
  ]);
  return core && media ? { ...core, media, mediaOrder: imageOrder(media) } : null;
}

/** Reads for a manual product link, all before the transaction. */
export async function readProductLink(
  pair: StorePair,
  workspaceId: string,
  gids: Record<Side, string>,
  winner: Side,
  db: Pick<Tx, "locationMapping">,
) {
  const [a, b, productA, productB] = await Promise.all([
    readProductVariants(pair.sourceShop, gids.A),
    readProductVariants(pair.targetShop, gids.B),
    readLinkedProduct(pair.sourceShop, gids.A),
    readLinkedProduct(pair.targetShop, gids.B),
  ]);
  for (const [variants, product, side] of [
    [a, productA, "A"],
    [b, productB, "B"],
  ] as const)
    if (!variants || !product)
      throw new DomainError(
        "PRODUCT_NOT_FOUND",
        `That product no longer exists in ${shopOfSide(pair, side)}.`,
        409,
      );
  const pairs = pairVariants(a!, b!);
  const locations = await mappedLocations(db as Tx, workspaceId, pair);
  const levels = await readOtherLevels(
    pair,
    otherSide(winner),
    pairs,
    locations,
  );
  return {
    pairs,
    levels,
    locations,
    products: { A: productA!, B: productB! },
    // Package 6: each variant's image, for its mediaLinkId bases.
    variantMedia: {
      A: a!.map((variant) => ({ id: variant.id, media: variantMediaOf(variant) })),
      B: b!.map((variant) => ({ id: variant.id, media: variantMediaOf(variant) })),
    },
  };
}

type LinkedProduct = NonNullable<Awaited<ReturnType<typeof readLinkedProduct>>>;

/**
 * The product half of the link transaction (5.1): one LinkSide per side with its base,
 * the shared tag base, and one AUTO_OVERWRITE row (resolution OWNER_LINK) for each field
 * that differs, so the next pass sees a change on the winner's side only and writes the
 * winner's value. A row that already has LinkSide rows has them rebound and their bases
 * replaced; its open intents are closed, because the bases now come from a fresh read.
 * Then a pass carrying trigger owner, so the winner's values cross even with AUTOMATIC off.
 */
export async function linkProductSides(
  tx: Tx,
  input: {
    workspaceId: string;
    pair: StorePair;
    link: ProductMapping;
    winner: Side;
    products: Record<Side, LinkedProduct>;
  },
  now: Date,
) {
  const { workspaceId, pair, link, winner, products } = input;
  const { base, tagBase, overwrites } = linkBases(
    { A: products.A.fields, B: products.B.fields },
    { A: products.A.tags, B: products.B.tags },
    winner,
  );
  for (const side of ["A", "B"] as const) {
    const data = {
      shopDomain: shopOfSide(pair, side),
      base: { ...base[side], mediaOrder: products[side].mediaOrder },
      lastReadUpdatedAt: products[side].updatedAt
        ? new Date(products[side].updatedAt!)
        : null,
      lastWriteUpdatedAt: null,
      lastDeliveryUpdatedAt: null,
      lastCatalogHash: null,
      lastStockHash: null,
      mediaJobId: null,
      rejected: {},
    };
    await tx.linkSide.upsert({
      where: { productMappingId_side: { productMappingId: link.id, side } },
      create: { productMappingId: link.id, side, ...data },
      update: { ...data, baseVersion: { increment: 1 } },
    });
  }
  await tx.productMapping.update({
    where: { id: link.id },
    data: { tagBase },
  });
  await tx.writeIntent.updateMany({
    where: { productMappingId: link.id, status: "PENDING" },
    data: { status: "NOT_APPLIED", resolvedAt: now },
  });
  for (const overwrite of overwrites)
    await tx.syncConflict.create({
      data: {
        workspaceId,
        code: "AUTO_OVERWRITE",
        status: "RESOLVED",
        resolvedAt: now,
        resolution: "OWNER_LINK",
        resourceId: link.id,
        field: overwrite.field,
        sourceValue: overwrite.A as Prisma.InputJsonValue,
        targetValue: overwrite.B as Prisma.InputJsonValue,
        details: { link: link.id, winner, landed: null },
      },
    });
  await tx.syncJob.create({
    data: {
      idempotencyKey: `pass:${link.id}:link:owner:${randomUUID()}`,
      workspaceId,
      policyId: "",
      operation: "PRODUCT_PASS",
      sourceShop: pair.sourceShop,
      targetShop: pair.targetShop,
      lane: 0,
      linkId: link.id,
      availableAt: now,
      payload: { trigger: "owner", ownerAt: now.toISOString(), full: true },
    },
  });
  return { fields: overwrites.length };
}

/** The manual product link's transaction: the row, its sides and bases, variant rows and keys. */
export async function linkProduct(
  tx: Tx,
  input: {
    workspaceId: string;
    pair: StorePair;
    gids: Record<Side, string>;
    winner: Side;
    reads: Awaited<ReturnType<typeof readProductLink>>;
  },
  now: Date,
) {
  const link = await linkRow(
    tx,
    input.workspaceId,
    input.pair,
    input.gids,
    now,
  );
  const sides = await linkProductSides(
    tx,
    {
      workspaceId: input.workspaceId,
      pair: input.pair,
      link,
      winner: input.winner,
      products: input.reads.products,
    },
    now,
  );
  const result = await linkVariants(
    tx,
    {
      workspaceId: input.workspaceId,
      pair: input.pair,
      link,
      winner: input.winner,
      pairs: input.reads.pairs,
      levels: input.reads.levels,
      locationsRead: input.reads.locations,
    },
    now,
  );
  // Package 6: images pair by content stamp (image-pass.server.ts).
  const images = await linkImages(
    tx,
    {
      workspaceId: input.workspaceId,
      pair: input.pair,
      link,
      winner: input.winner,
      media: {
        A: input.reads.products.A.media,
        B: input.reads.products.B.media,
      },
      variants: input.reads.variantMedia,
    },
    now,
  );
  return { link, ...result, overwritten: sides.fields, images: images.images };
}

/** The live link holding both products, for a manual variant row. */
export async function parentLink(
  tx: Tx,
  workspaceId: string,
  pair: StorePair,
  products: Record<Side, string>,
) {
  const shops = [pair.sourceShop, pair.targetShop];
  const links = await tx.productMapping.findMany({
    where: {
      workspaceId,
      state: "ACTIVE",
      sourceShopDomain: { in: shops },
      targetShopDomain: { in: shops },
    },
  });
  return links.find((link) => {
    const sides = productSides(link, pair);
    return (
      sides.A.productGid === products.A && sides.B.productGid === products.B
    );
  });
}

/**
 * "Stop syncing this product" (5.1 item 4): the link becomes UNLINKED and keeps its row,
 * or ABANDONED when it holds one GID; its variant rows become REMOVED; every key
 * retires with its sides; the link's PENDING and RETRY jobs are cancelled.
 */
export async function stopSyncing(tx: Tx, link: ProductMapping, now: Date) {
  if (["UNLINKED", "ABANDONED", "DELETED", "DELETING"].includes(link.state))
    throw new DomainError(
      "LINK_STATE",
      `This product's link is ${describe(link.state)}, so it cannot be stopped.`,
      409,
    );
  const both = !!link.sourceProductGid && !!link.targetProductGid;
  await tx.productMapping.update({
    where: { id: link.id },
    data: { state: both ? "UNLINKED" : "ABANDONED", holdReason: null },
  });
  const variants = await tx.variantMapping.findMany({
    where: { productMappingId: link.id },
    select: { id: true },
  });
  const ids = variants.map((row) => row.id);
  await retireKeys(tx, await liveKeysOf(tx, { variantMappingIds: ids }), now);
  await tx.variantMapping.updateMany({
    where: { id: { in: ids }, state: { not: "REMOVED" } },
    data: { state: "REMOVED" },
  });
  const cancelled = await tx.syncJob.updateMany({
    where: { linkId: link.id, status: { in: ["PENDING", "RETRY"] } },
    data: {
      status: "CANCELLED",
      lastError: "STOPPED: The owner stopped syncing this product.",
    },
  });
  return { variants: ids.length, jobs: cancelled.count };
}

/** A variant row it removes becomes REMOVED, with its keys retired. */
export async function removeVariantRow(tx: Tx, id: string, now: Date) {
  await retireKeys(tx, await liveKeysOf(tx, { variantMappingIds: [id] }), now);
  await tx.variantMapping.update({ where: { id }, data: { state: "REMOVED" } });
}

/** A location row goes only after its keys are retired, with the pair paused (4.4). */
export async function removeLocationRow(tx: Tx, id: string, now: Date) {
  await retireKeys(tx, await liveKeysOf(tx, { locationMappingIds: [id] }), now);
  await tx.locationMapping.delete({ where: { id } });
}

export { variantSides };
