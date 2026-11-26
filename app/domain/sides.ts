/**
 * Sides A and B of a store pair (WPAS-v2 section 4). Side A is `StorePair.sourceShop`,
 * fixed for life. Side comes from the shop, never from the column: a mapping row from
 * the old path can hold side B in its source columns, so every read of a
 * ProductMapping, VariantMapping or LocationMapping row goes through these.
 */
import { DomainError } from "./errors";

export type Side = "A" | "B";
export type PairShops = { sourceShop: string; targetShop: string };
export const otherSide = (side: Side): Side => (side === "A" ? "B" : "A");

/** The side a shop is in this pair. A shop outside the pair is a broken row. */
export function sideOfShop(pair: PairShops, shop: string): Side {
  if (shop === pair.sourceShop) return "A";
  if (shop === pair.targetShop) return "B";
  throw new DomainError(
    "PAIR_MISMATCH",
    "This mapping does not belong to the store pair.",
    409,
  );
}
export const shopOfSide = (pair: PairShops, side: Side) =>
  side === "A" ? pair.sourceShop : pair.targetShop;

type Row = { sourceShopDomain: string; targetShopDomain: string };
/** Whether the row's source columns hold side A. */
function sourceIsA(row: Row, pair: PairShops) {
  const source = sideOfShop(pair, row.sourceShopDomain);
  if (sideOfShop(pair, row.targetShopDomain) === source)
    throw new DomainError(
      "PAIR_MISMATCH",
      "A mapping must connect the two stores of the pair.",
      409,
    );
  return source === "A";
}
function sidesOf<R extends Row, T>(
  row: R,
  pair: PairShops,
  source: (row: R) => T,
  target: (row: R) => T,
): Record<Side, T & { shop: string }> {
  const a = sourceIsA(row, pair);
  const fromSource = { ...source(row), shop: row.sourceShopDomain };
  const fromTarget = { ...target(row), shop: row.targetShopDomain };
  return a
    ? { A: fromSource, B: fromTarget }
    : { A: fromTarget, B: fromSource };
}

export const productSides = <
  R extends Row & {
    sourceProductGid: string | null;
    targetProductGid: string | null;
  },
>(
  row: R,
  pair: PairShops,
) =>
  sidesOf(
    row,
    pair,
    (r) => ({ productGid: r.sourceProductGid }),
    (r) => ({ productGid: r.targetProductGid }),
  );

export const variantSides = <
  R extends Row & {
    sourceVariantGid: string;
    targetVariantGid: string;
    sourceInventoryGid: string | null;
    targetInventoryGid: string | null;
  },
>(
  row: R,
  pair: PairShops,
) =>
  sidesOf(
    row,
    pair,
    (r) => ({
      variantGid: r.sourceVariantGid,
      inventoryGid: r.sourceInventoryGid,
    }),
    (r) => ({
      variantGid: r.targetVariantGid,
      inventoryGid: r.targetInventoryGid,
    }),
  );

export const locationSides = <
  R extends Row & { sourceLocationGid: string; targetLocationGid: string },
>(
  row: R,
  pair: PairShops,
) =>
  sidesOf(
    row,
    pair,
    (r) => ({ locationGid: r.sourceLocationGid }),
    (r) => ({ locationGid: r.targetLocationGid }),
  );
