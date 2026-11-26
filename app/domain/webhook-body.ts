/**
 * Identities and times read from a signed delivery body. Shopify's ids can exceed 2^53,
 * which JSON.parse rounds, so a GID is taken from `admin_graphql_api_id` when the body
 * has it; verifyWebhook also keeps an integer that is not exact as its source text.
 */

type Body = Record<string, unknown>;
const isObject = (value: unknown): value is Body =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** A whole number exactly as sent: a safe integer, or its digits as text. */
function exactId(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
    return String(value);
  if (typeof value === "string" && /^[1-9][0-9]{0,30}$/.test(value))
    return value;
  return undefined;
}
function gidOf(value: unknown, resource: string) {
  if (typeof value !== "string") return undefined;
  const match = new RegExp(
    `^gid://shopify/${resource}/([1-9][0-9]{0,30})$`,
  ).exec(value);
  return match ? `gid://shopify/${resource}/${match[1]}` : undefined;
}

export const productGid = (id: string) => `gid://shopify/Product/${id}`;
export const inventoryItemGid = (id: string) =>
  `gid://shopify/InventoryItem/${id}`;
export const locationGid = (id: string) => `gid://shopify/Location/${id}`;

/** products/create, products/update and products/delete (whose body is only `{id}`). */
export function productGidFrom(body: unknown) {
  if (!isObject(body)) return undefined;
  const signed = gidOf(body.admin_graphql_api_id, "Product");
  if (signed) return signed;
  const id = exactId(body.id);
  return id ? productGid(id) : undefined;
}

/** inventory_items/update. */
export function inventoryItemGidFrom(body: unknown) {
  if (!isObject(body)) return undefined;
  const signed = gidOf(body.admin_graphql_api_id, "InventoryItem");
  if (signed) return signed;
  const id = exactId(body.id);
  return id ? inventoryItemGid(id) : undefined;
}

/**
 * inventory_levels/update. The documented sample is
 * `"admin_graphql_api_id": "gid://shopify/InventoryLevel/24826418?inventory_item_id=271878346596884015"`
 * with `"location_id": 24826418`. The item comes from that GID's query, which is exact;
 * the location from `location_id` while it is exact, and else from the GID's path,
 * which the sample shows is the location's id.
 */
export function inventoryLevelFrom(body: unknown): {
  itemGid?: string;
  locationGid?: string;
} {
  if (!isObject(body)) return {};
  const level =
    typeof body.admin_graphql_api_id === "string"
      ? /^gid:\/\/shopify\/InventoryLevel\/([1-9][0-9]{0,30})\?(.*)$/.exec(
          body.admin_graphql_api_id,
        )
      : null;
  const query = level ? new URLSearchParams(level[2]) : undefined;
  const item =
    exactId(query?.get("inventory_item_id")) ?? exactId(body.inventory_item_id);
  const location = exactId(body.location_id) ?? (level ? level[1] : undefined);
  return {
    itemGid: item ? inventoryItemGid(item) : undefined,
    locationGid: location ? locationGid(location) : undefined,
  };
}

const RFC_3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
/** The body's updated_at, which the signature covers. */
export function signedUpdatedAt(body: unknown) {
  if (!isObject(body) || typeof body.updated_at !== "string") return undefined;
  if (!RFC_3339.test(body.updated_at)) return undefined;
  const time = new Date(body.updated_at);
  return Number.isNaN(time.getTime()) ? undefined : time;
}

/**
 * JSON.parse that keeps an integer it cannot hold exactly as its source digits.
 * Exact numbers are unchanged. Where the runtime gives no source text, it parses as
 * JSON.parse does.
 */
export function parseExactJson(text: string): unknown {
  return JSON.parse(text, function (
    this: unknown,
    _key: string,
    value: unknown,
    context?: { source?: string },
  ) {
    if (
      typeof value === "number" &&
      !Number.isSafeInteger(value) &&
      typeof context?.source === "string" &&
      /^-?[0-9]+$/.test(context.source)
    )
      return context.source;
    return value;
  } as (this: unknown, key: string, value: unknown) => unknown);
}
