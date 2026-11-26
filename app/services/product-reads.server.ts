import { normalizeShop } from "../domain/guards";
import {
  PRODUCT_CORE_QUERY,
  PRODUCT_EXISTS_QUERY,
  PRODUCT_MEDIA_PAGE,
  PRODUCT_MEDIA_QUERY,
} from "../domain/product-operations";
import {
  productFieldsOf,
  type ProductFields,
  type ProductNode,
} from "../domain/product-merge";
import { SyncError } from "../domain/sync";
import type { ProductOption } from "../domain/variant-merge";
import { shopifyRequest } from "./shopify-client.server";

/**
 * Live product reads (WPAS-v2 5.4 and 5.5), each in its own store with its own token.
 * A read that another shop answered is never believed: under one app per store a
 * crossed credential would otherwise look like a store whose products all changed or
 * went missing.
 */

export type LiveProduct = {
  gid: string;
  shop: string;
  fields: ProductFields;
  tags: string[];
  updatedAt: string | null;
  /** Options with their values, for the structure compare (package 5). */
  options?: ProductOption[];
};

/** The shop answered for a different store than the one asked. */
export class ShopMismatch extends SyncError {
  constructor(
    public shop: string,
    public answeredFor: string | null,
  ) {
    super(
      "SHOP_MISMATCH",
      "Shopify answered for a different store than the one asked.",
    );
  }
}

const domainOf = (value: string) => {
  try {
    return normalizeShop(value);
  } catch {
    return null;
  }
};
function assertShop(shop: string, answered: string | null | undefined) {
  const own = domainOf(shop);
  if (!answered || !own || domainOf(answered) !== own)
    throw new ShopMismatch(shop, answered ?? null);
}

type CoreAnswer = {
  shop?: { myshopifyDomain?: string | null } | null;
  product: (ProductNode & { tags?: string[] | null }) | null;
};

/** One product's synced fields and tags; null when Shopify returns no product. */
export async function readProductCore(
  shop: string,
  gid: string,
): Promise<LiveProduct | null> {
  const body = await shopifyRequest<CoreAnswer>(shop, PRODUCT_CORE_QUERY, {
    id: gid,
  });
  assertShop(shop, body.shop?.myshopifyDomain);
  if (!body.product) return null;
  if (body.product.id !== gid)
    throw new SyncError(
      "PARTIAL_GRAPHQL_ERROR",
      "Shopify returned a different product than the one asked for.",
      true,
    );
  return liveProductOf(shop, body.product);
}

/** A product node, from a read or a mutation response, as a LiveProduct. */
export function liveProductOf(
  shop: string,
  node: ProductNode & { tags?: string[] | null; options?: ProductOption[] | null },
): LiveProduct {
  return {
    gid: node.id,
    shop,
    fields: productFieldsOf(node),
    tags: [...(node.tags ?? [])],
    updatedAt: node.updatedAt ?? null,
    ...(node.options ? { options: node.options } : {}),
  };
}

type MediaAnswer = {
  product: {
    id: string;
    media: {
      nodes: { id: string; mediaContentType?: string | null }[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
};

/**
 * The product's image GIDs in position order, all pages: this side's media order in its
 * own form, kept in the base for the image step (package 6). Null when the product is gone.
 */
export async function readMediaOrder(shop: string, gid: string) {
  const order: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < 100; page++) {
    const body: MediaAnswer = await shopifyRequest<MediaAnswer>(
      shop,
      PRODUCT_MEDIA_QUERY,
      { id: gid, first: PRODUCT_MEDIA_PAGE, after },
    );
    if (!body.product) return null;
    for (const node of body.product.media.nodes)
      if (node.mediaContentType === "IMAGE") order.push(node.id);
    if (!body.product.media.pageInfo.hasNextPage) return order;
    after = body.product.media.pageInfo.endCursor;
  }
  throw new SyncError(
    "PARTIAL_GRAPHQL_ERROR",
    "Shopify kept returning pages of media.",
    true,
  );
}

/**
 * The proof a product is gone (5.5 stage 1): `nodes` returns null with no errors, and
 * the answer is for this store. shopifyRequest throws on any GraphQL error, a throttle
 * or an auth failure, none of which is "gone".
 */
export async function productGone(shop: string, gid: string) {
  const body = await shopifyRequest<{
    shop?: { myshopifyDomain?: string | null } | null;
    nodes: ({ id: string } | null)[];
  }>(shop, PRODUCT_EXISTS_QUERY, { ids: [gid] });
  assertShop(shop, body.shop?.myshopifyDomain);
  if (!Array.isArray(body.nodes) || body.nodes.length !== 1)
    throw new SyncError(
      "PARTIAL_GRAPHQL_ERROR",
      "Shopify did not return one node for the product.",
      true,
    );
  return body.nodes[0] === null;
}
