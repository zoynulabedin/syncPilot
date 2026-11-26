/**
 * Contract cases T8 (product fields) and T13 for scripts/devstore-contract.ts (WPAS-v2
 * section 14), which package 2 builds and which refuses unless the shop is a
 * development store. These only ever touch the test product the script created, and
 * report what Shopify did; they decide nothing. Each takes the script's own request
 * function for one shop, so the write gates and the shop's own token still apply.
 */
import {
  PRODUCT_CORE_QUERY,
  PRODUCT_FIELDS_MUTATION,
  TAGS_ADD_MUTATION,
} from "../../app/domain/product-operations";

export type Request = <T>(
  document: string,
  variables: Record<string, unknown>,
) => Promise<T>;
type Node = {
  id: string;
  title?: string;
  handle?: string;
  descriptionHtml?: string;
  tags?: string[];
  updatedAt?: string;
  seo?: { title?: string | null; description?: string | null } | null;
  category?: { id?: string | null } | null;
};
type Answer = { userErrors?: { message: string }[]; product?: Node | null; node?: Node | null };

const read = async (request: Request, id: string) =>
  (await request<{ product: Node | null }>(PRODUCT_CORE_QUERY, { id })).product;

export type RoundTrip = {
  field: string;
  sent: unknown;
  response: unknown;
  stored: unknown;
  /** The response showed the stored form: a base may be taken from it (T8's question). */
  responseIsStored: boolean;
  errors: string[];
};

/**
 * T8, product fields: descriptionHtml, tags, handle and SEO sent through the passes'
 * own mutations, and whether each response shows the form Shopify stored. Also what
 * an empty SEO value and a null category do, which the 2026-10 docs do not say.
 */
export async function caseT8(request: Request, productId: string) {
  const stamp = Date.now().toString(36);
  const cases: [string, Record<string, unknown>, (node: Node | null | undefined) => unknown][] = [
    ["descriptionHtml", { descriptionHtml: `  <p>T8 ${stamp}</p>\n` }, (n) => n?.descriptionHtml],
    ["handle", { handle: `spm-t8-${stamp}`, redirectNewHandle: true }, (n) => n?.handle],
    ["seoTitle", { seo: { title: `T8 ${stamp}` } }, (n) => n?.seo?.title ?? null],
    ["seoTitle cleared", { seo: { title: "" } }, (n) => n?.seo?.title ?? null],
    ["seoDescription", { seo: { description: `T8 ${stamp}` } }, (n) => n?.seo?.description ?? null],
    ["category cleared", { category: null }, (n) => n?.category?.id ?? null],
  ];
  const trips: RoundTrip[] = [];
  for (const [field, input, pick] of cases) {
    const { productUpdate } = await request<{ productUpdate: Answer }>(
      PRODUCT_FIELDS_MUTATION,
      { product: { id: productId, ...input } },
    );
    const stored = await read(request, productId);
    const response = pick(productUpdate.product);
    trips.push({
      field,
      sent: Object.values(input)[0],
      response,
      stored: pick(stored),
      responseIsStored:
        JSON.stringify(response) === JSON.stringify(pick(stored)),
      errors: (productUpdate.userErrors ?? []).map((e) => e.message),
    });
  }
  const tags = [`T8 Tag ${stamp}`, `t8 tag ${stamp}`];
  const { tagsAdd } = await request<{ tagsAdd: Answer }>(TAGS_ADD_MUTATION, {
    id: productId,
    tags,
  });
  const stored = await read(request, productId);
  trips.push({
    field: "tags (two that differ only in case)",
    sent: tags,
    response: tagsAdd.node?.tags ?? null,
    stored: stored?.tags ?? null,
    responseIsStored:
      JSON.stringify(tagsAdd.node?.tags ?? null) ===
      JSON.stringify(stored?.tags ?? null),
    errors: (tagsAdd.userErrors ?? []).map((e) => e.message),
  });
  return trips;
}

/**
 * T13: whether an edit fires products/update and moves Product.updatedAt. Package 3
 * writes SEO; weight, tracked and requiresShipping (package 5) and alt (package 6) are
 * added with their mutations. `deliveriesSince` is the script's view of the deployed
 * app's received products/update deliveries for this product.
 */
export async function caseT13(
  request: Request,
  productId: string,
  deliveriesSince: (since: Date) => Promise<number>,
  settleMs = 30_000,
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
) {
  const before = await read(request, productId);
  const since = new Date();
  const { productUpdate } = await request<{ productUpdate: Answer }>(
    PRODUCT_FIELDS_MUTATION,
    { product: { id: productId, seo: { description: `T13 ${Date.now()}` } } },
  );
  await wait(settleMs);
  const after = await read(request, productId);
  return [
    {
      edit: "seo.description",
      movedUpdatedAt: before?.updatedAt !== after?.updatedAt,
      deliveries: await deliveriesSince(since),
      errors: (productUpdate.userErrors ?? []).map((e) => e.message),
    },
  ];
}
