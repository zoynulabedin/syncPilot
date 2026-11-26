/**
 * Contract case T14 and the delete parts of T2 and T9 for scripts/devstore-contract.ts
 * (WPAS-v2 section 14), package 7. It runs last, as the delete of the one test product
 * the script created, and only with PRODUCT_DELETE_ENABLED "true" for the run. It
 * reports what Shopify did and decides nothing:
 * - T14: the deliveries `productDelete` causes, and whether a product on an open order
 *   is deleted at all (a person opens the order first, when prompts are on);
 * - T2, delete part: whether the app's own delete produces a products/delete delivery;
 * - T9, delete part: whether the product's image URLs still load after the delete.
 */
import {
  PRODUCT_DELETE_MUTATION,
  PRODUCT_EXISTS_QUERY,
  PRODUCT_MEDIA_PAGE,
  PRODUCT_MEDIA_QUERY,
} from "../../app/domain/product-operations";

export type DeleteRequest = <T>(
  document: string,
  variables: Record<string, unknown>,
) => Promise<T>;

type Media = {
  product: {
    media: { nodes: { image?: { url?: string | null } | null }[] };
  } | null;
};
type Deleted = {
  productDelete?: {
    deletedProductId?: string | null;
    userErrors?: { message: string }[];
  } | null;
};

export async function caseT14(input: {
  request: DeleteRequest;
  productId: string;
  /** The test product's inventory items, whose deliveries count too. */
  items: string[];
  deliveries: (since: Date, ids: string[]) => Promise<{ topic: string }[]>;
  /** Asks a person to open an order on the product; null skips that part. */
  ask: ((question: string) => Promise<string>) | null;
  /** The HTTP status an image URL answers now, or null when it cannot be fetched. */
  fetchStatus: (url: string) => Promise<number | null>;
  wait: (ms: number) => Promise<void>;
  now: () => Date;
  settleMs?: number;
}) {
  const { request, productId } = input;
  const media = await request<Media>(PRODUCT_MEDIA_QUERY, {
    id: productId,
    first: PRODUCT_MEDIA_PAGE,
    after: null,
  });
  const urls = (media.product?.media.nodes ?? [])
    .map((node) => node.image?.url)
    .filter((url): url is string => !!url);
  let openOrder = false;
  if (input.ask) {
    const answer = await input.ask(
      `T14: in the admin, create an order (a draft order is enough) holding product ${productId} and leave it open. Press Enter when done, or type skip.\n`,
    );
    openOrder = answer.trim().toLowerCase() !== "skip";
  }
  const since = input.now();
  const { productDelete } = await request<Deleted>(PRODUCT_DELETE_MUTATION, {
    input: { id: productId },
    synchronous: true,
  });
  await input.wait(input.settleMs ?? 30_000);
  const exists = await request<{ nodes: (unknown | null)[] }>(
    PRODUCT_EXISTS_QUERY,
    { ids: [productId] },
  );
  const received = await input.deliveries(since, [productId, ...input.items]);
  const images = [];
  for (const url of urls)
    images.push({ url, status: await input.fetchStatus(url) });
  return {
    deleted: productDelete?.deletedProductId === productId,
    gone: Array.isArray(exists.nodes) && exists.nodes[0] === null,
    userErrors: (productDelete?.userErrors ?? []).map((e) => e.message),
    openOrder,
    // T2's delete part: a delivery for the app's own delete or not.
    ownDeleteDelivered: received.some((row) => row.topic === "PRODUCTS_DELETE"),
    byTopic: received.reduce<Record<string, number>>((count, row) => {
      count[row.topic] = (count[row.topic] ?? 0) + 1;
      return count;
    }, {}),
    // T9's delete part: whether Shopify's CDN URLs survive the delete.
    images,
  };
}
