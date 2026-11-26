/**
 * Two short hashes of a products/* delivery body (WPAS-v2 section 6), so intake can tell
 * a sale from a product edit without a call to Shopify. The catalog hash covers the
 * fields a person edits; the stock hash covers each variant's inventory_quantity. Both
 * leave out updated_at, old_inventory_quantity and other volatile fields. The body is
 * never stored. Anything unexpected gives no hashes, which only costs one read.
 */
import { createHash } from "node:crypto";

/** Shopify puts at most the first 100 variants in the body. */
export const DELIVERY_VARIANT_LIMIT = 100;

const PRODUCT_FIELDS = [
  "title",
  "body_html",
  "vendor",
  "product_type",
  "handle",
  "status",
  "category",
  "options",
] as const;
const VARIANT_FIELDS = [
  "price",
  "compare_at_price",
  "sku",
  "barcode",
  "barcodes",
  "taxable",
  "inventory_policy",
  "position",
  "option1",
  "option2",
  "option3",
  "image_id",
] as const;

type Body = Record<string, unknown>;
const isObject = (value: unknown): value is Body =>
  !!value && typeof value === "object" && !Array.isArray(value);
const idOf = (value: unknown) =>
  typeof value === "number" || typeof value === "string"
    ? String(value)
    : undefined;

/** JSON with object keys sorted, so equal content gives one text. */
function canonical(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
const shortHash = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 32);

/** Tags arrive as one comma-separated string; each tag is its own value. */
function tagList(value: unknown) {
  const tags = Array.isArray(value)
    ? value.map(String)
    : typeof value === "string"
      ? value.split(",")
      : [];
  return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))].sort();
}
/** Media and images: only which ones, and their alt text. */
function mediaList(value: unknown) {
  if (!Array.isArray(value)) return null;
  return value.map((item) =>
    isObject(item)
      ? { id: idOf(item.id) ?? null, alt: item.alt ?? null }
      : null,
  );
}

export type DeliveryHashes = {
  catalogHash: string | null;
  stockHash: string | null;
};
const NONE: DeliveryHashes = { catalogHash: null, stockHash: null };

export function productDeliveryHashes(body: unknown): DeliveryHashes {
  try {
    if (!isObject(body) || !Array.isArray(body.variants)) return NONE;
    const variants = body.variants;
    // Over 100 variants the body is incomplete, so no delivery can be a known sale.
    if (variants.length >= DELIVERY_VARIANT_LIMIT) return NONE;
    if (!variants.every((variant) => isObject(variant) && idOf(variant.id)))
      return NONE;
    const sorted = [...(variants as Body[])].sort((a, b) =>
      idOf(a.id)!.localeCompare(idOf(b.id)!),
    );
    const product: Record<string, unknown> = {};
    for (const field of PRODUCT_FIELDS) product[field] = body[field] ?? null;
    product.tags = tagList(body.tags);
    product.media = mediaList(body.media);
    product.images = mediaList(body.images);
    product.variants = sorted.map((variant) => {
      const fields: Record<string, unknown> = { id: idOf(variant.id) };
      for (const field of VARIANT_FIELDS)
        fields[field] = variant[field] ?? null;
      return fields;
    });
    const stock = sorted
      .map(
        (variant) =>
          `${idOf(variant.id)}:${canonical(variant.inventory_quantity)}`,
      )
      .join(",");
    return {
      catalogHash: shortHash(canonical(product)),
      stockHash: shortHash(stock),
    };
  } catch {
    return NONE;
  }
}
