/**
 * Contract case T7, its rewrite part, for scripts/devstore-contract.ts (WPAS-v2 section
 * 14 and 5.4 Structure): "Use store A's" and "Use store B's" send productSet with
 * identifier.id, the complete option and variant list, the matched variants' ids, and
 * no `files`. On the script's own test product only, it adds a variant through a
 * rewrite and removes it through another, and reports whether the matched variants
 * kept their ids, inventory items and `available`, and whether images stayed. If they
 * did not, both rewrites stay off and a structure hold is resolved by hand.
 */
import {
  PRODUCT_MEDIA_PAGE,
  PRODUCT_MEDIA_QUERY,
  STRUCTURE_REWRITE_MUTATION,
} from "../../app/domain/product-operations";
import {
  PRODUCT_VARIANTS_PAGE,
  PRODUCT_VARIANTS_QUERY,
} from "../../app/domain/sync-operations";

export type RewriteRequest = <T>(
  document: string,
  variables: Record<string, unknown>,
) => Promise<T>;
type Variant = {
  id: string;
  selectedOptions: { name: string; value: string }[];
  inventoryItem: { id: string } | null;
};

const variantsOf = async (request: RewriteRequest, id: string) =>
  (
    await request<{ product: { variants: { nodes: Variant[] } } | null }>(
      PRODUCT_VARIANTS_QUERY,
      { id, first: PRODUCT_VARIANTS_PAGE, after: null },
    )
  ).product?.variants.nodes ?? [];
const mediaOf = async (request: RewriteRequest, id: string) =>
  (
    await request<{ product: { media: { nodes: { id: string }[] } } | null }>(
      PRODUCT_MEDIA_QUERY,
      { id, first: PRODUCT_MEDIA_PAGE, after: null },
    )
  ).product?.media.nodes.map((node) => node.id) ?? [];

/**
 * `available(item)` reads one item's available at the run's location. The product has
 * one option with the matched variants' values; a third value is added, then dropped.
 */
export async function caseT7Rewrite(
  request: RewriteRequest,
  productId: string,
  available: (item: string) => Promise<number>,
) {
  const before = await variantsOf(request, productId);
  const option = before[0]?.selectedOptions[0]?.name ?? "Policy";
  const values = before.map((variant) => variant.selectedOptions[0].value);
  const stock = new Map<string, number>();
  for (const variant of before)
    if (variant.inventoryItem)
      stock.set(variant.id, await available(variant.inventoryItem.id));
  const media = await mediaOf(request, productId);
  const matched = before.map((variant) => ({
    id: variant.id,
    optionValues: variant.selectedOptions.map((o) => ({
      optionName: o.name,
      name: o.value,
    })),
  }));
  const rewrite = (extra: boolean) =>
    request<{
      productSet: {
        product: { variants: { nodes: Variant[] } } | null;
        userErrors: { code?: string; message: string }[];
      };
    }>(STRUCTURE_REWRITE_MUTATION, {
      identifier: { id: productId },
      synchronous: true,
      variantsFirst: before.length + 2,
      input: {
        productOptions: [
          {
            name: option,
            position: 1,
            values: [...values, ...(extra ? ["Rewrite"] : [])].map((name) => ({
              name,
            })),
          },
        ],
        variants: [
          ...matched,
          ...(extra
            ? [
                {
                  optionValues: [{ optionName: option, name: "Rewrite" }],
                  price: "1.00",
                  inventoryItem: { tracked: true },
                },
              ]
            : []),
        ],
      },
    });
  const added = await rewrite(true);
  const afterAdd = await variantsOf(request, productId);
  const removed = await rewrite(false);
  const afterRemove = await variantsOf(request, productId);
  const kept = (list: Variant[]) =>
    before.every((variant) =>
      list.some(
        (other) =>
          other.id === variant.id &&
          other.inventoryItem?.id === variant.inventoryItem?.id,
      ),
    );
  const stockAfter = new Map<string, number>();
  for (const variant of before)
    if (variant.inventoryItem)
      stockAfter.set(variant.id, await available(variant.inventoryItem.id));
  const mediaAfter = await mediaOf(request, productId);
  const result = {
    addErrors: added.productSet.userErrors,
    removeErrors: removed.productSet.userErrors,
    variantAdded: afterAdd.length === before.length + 1,
    variantRemoved: afterRemove.length === before.length,
    idsAndItemsKept: kept(afterAdd) && kept(afterRemove),
    availableKept: [...stock].every(([id, n]) => stockAfter.get(id) === n),
    media: { before: media, after: mediaAfter },
    imagesKept:
      media.length === mediaAfter.length &&
      media.every((id) => mediaAfter.includes(id)),
  };
  return {
    pass:
      !result.addErrors.length &&
      !result.removeErrors.length &&
      result.variantAdded &&
      result.variantRemoved &&
      result.idsAndItemsKept &&
      result.availableKept &&
      result.imagesKept,
    result,
  };
}
