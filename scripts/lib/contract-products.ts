/**
 * Contract cases T8 (product fields) and T13 for scripts/devstore-contract.ts (WPAS-v2
 * section 14), which package 2 builds and which refuses unless the shop is a
 * development store. These only ever touch the test product the script created, and
 * report what Shopify did; they decide nothing. Each takes the script's own request
 * function for one shop, so the write gates and the shop's own token still apply.
 */
import {
  productUpdateInput,
  type ProductFields,
} from "../../app/domain/product-merge";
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
  /**
   * The SEO sub-field the write left alone, before and after. `required`: the input is
   * the one a pass sends, which relies on it surviving.
   */
  untouched?: {
    field: string;
    before: unknown;
    after: unknown;
    survived: boolean;
    required: boolean;
  };
};

const seoTitleOf = (n: Node | null | undefined) => n?.seo?.title ?? null;
const seoDescriptionOf = (n: Node | null | undefined) =>
  n?.seo?.description ?? null;

/**
 * T8, product fields: descriptionHtml, tags, handle and SEO sent through the passes'
 * own mutations, and whether each response shows the form Shopify stored. SEO goes as a
 * pass sends it (productUpdateInput: both sub-fields, the untouched one with its own
 * value), and the untouched one must survive; one sub-field sent alone shows what
 * SEOInput does with the other. Also what an empty SEO value and clearing a category
 * set just before do, which the 2026-10 docs do not say.
 */
export async function caseT8(request: Request, productId: string) {
  const stamp = Date.now().toString(36);
  type Input = (now: Node | null) => Record<string, unknown>;
  const plain =
    (input: Record<string, unknown>): Input =>
    () => ({ id: productId, ...input });
  // The input a pass builds for these fields, from the product as read just before.
  const asPass =
    (fields: Partial<ProductFields>): Input =>
    (now) =>
      productUpdateInput(productId, fields, {
        seoTitle: seoTitleOf(now),
        seoDescription: seoDescriptionOf(now),
      });
  const cases: {
    field: string;
    input: Input;
    pick: (node: Node | null | undefined) => unknown;
    untouched?: [string, (node: Node | null | undefined) => unknown, boolean];
  }[] = [
    { field: "descriptionHtml", input: plain({ descriptionHtml: `  <p>T8 ${stamp}</p>\n` }), pick: (n) => n?.descriptionHtml },
    { field: "handle", input: plain({ handle: `spm-t8-${stamp}`, redirectNewHandle: true }), pick: (n) => n?.handle },
    { field: "seoDescription", input: asPass({ seoDescription: `T8 ${stamp}` }), pick: seoDescriptionOf, untouched: ["seoTitle", seoTitleOf, true] },
    { field: "seoTitle", input: asPass({ seoTitle: `T8 ${stamp}` }), pick: seoTitleOf, untouched: ["seoDescription", seoDescriptionOf, true] },
    { field: "seoTitle cleared", input: asPass({ seoTitle: null }), pick: seoTitleOf, untouched: ["seoDescription", seoDescriptionOf, true] },
    { field: "seoTitle alone", input: plain({ seo: { title: `T8 alone ${stamp}` } }), pick: seoTitleOf, untouched: ["seoDescription", seoDescriptionOf, false] },
    { field: "category set", input: plain({ category: "gid://shopify/TaxonomyCategory/aa" }), pick: (n) => n?.category?.id ?? null },
    { field: "category cleared", input: plain({ category: null }), pick: (n) => n?.category?.id ?? null },
  ];
  const trips: RoundTrip[] = [];
  for (const { field, input, pick, untouched } of cases) {
    const before = await read(request, productId);
    const product = input(before ?? null);
    const { productUpdate } = await request<{ productUpdate: Answer }>(
      PRODUCT_FIELDS_MUTATION,
      { product },
    );
    const stored = await read(request, productId);
    const response = pick(productUpdate.product);
    trips.push({
      field,
      sent: Object.entries(product).find(([key]) => key !== "id")?.[1],
      response,
      stored: pick(stored),
      responseIsStored:
        JSON.stringify(response) === JSON.stringify(pick(stored)),
      errors: (productUpdate.userErrors ?? []).map((e) => e.message),
      ...(untouched
        ? {
            untouched: {
              field: untouched[0],
              before: untouched[1](before),
              after: untouched[1](stored),
              // SEO: null equals empty (5.4 Base).
              survived:
                (untouched[1](before) || null) ===
                (untouched[1](stored) || null),
              required: untouched[2],
            },
          }
        : {}),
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
