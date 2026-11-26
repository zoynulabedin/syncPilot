import { createHash, randomUUID } from "node:crypto";
import prisma from "../../../app/db.server";
import { SyncError } from "../../../app/domain/sync";
import {
  GATE_CODES,
  GATE_MESSAGES,
  closedGate,
  requiredGates,
  type GateRequest,
} from "../../../app/domain/write-gates";

/**
 * The product side of a stateful two-store fake (WPAS-v2 section 13), plugged in at
 * the vi.mock of shopifyRequest. It keeps each store's products with their own
 * updatedAt, answers the product passes' operations as the 2026-10 documents describe
 * them, enforces the write gates as shopifyRequest does, and records every call with
 * the shop that made it. Faults: a lost request or response on the next mutation, a
 * normalising store, a taken handle, a store that answers for another, and deliveries
 * for the app's own writes (echoes), on or off.
 */

export type FakeProduct = {
  id: string;
  title: string;
  handle: string;
  status: string;
  descriptionHtml: string;
  vendor: string;
  productType: string;
  tags: string[];
  seoTitle: string | null;
  seoDescription: string | null;
  categoryId: string | null;
  updatedAt: number;
  stock: number;
  variants: {
    id: string;
    size: string;
    item: string;
    /** Package 6: the variant's image, and its own updatedAt. */
    media?: string | null;
    updatedAt?: number;
  }[];
  /** Package 6: the product's media in position order (tests/integration/images). */
  media?: FakeMedia[];
  /** A kind the copy never sends (package 4's new-product path excludes it). */
  giftCard?: boolean;
};
/** One media node of a fake product (package 6). */
export type FakeMedia = {
  id: string;
  alt: string;
  type: string;
  status: string;
  createdAt: number;
  readyAt: number;
  width: number;
  height: number;
  fileSize: number;
  url: string;
  error?: string;
};
/** Answers a call before the product fake does, or returns undefined (package 6). */
export type FakeExtension = (
  call: Call,
  store: Map<string, FakeProduct>,
) => unknown | Promise<unknown>;
export type Call = {
  shop: string;
  operation: string;
  variables: Record<string, unknown>;
  options: GateRequest;
};
type Fault = "lostRequest" | "lostResponse" | "refused";

const MUTATIONS = new Set([
  "SyncPilotProductFields",
  "SyncPilotTagsAdd",
  "SyncPilotTagsRemove",
]);
export const DELETE_MUTATIONS = new Set([
  "SyncPilotProductDelete",
  "SyncPilotVariantsDelete",
  "SyncPilotFileDelete",
]);

let numbers = 7_000_000;
export class FakeShopify {
  stores = new Map<string, Map<string, FakeProduct>>();
  owner = new Map<string, string>();
  calls: Call[] = [];
  /** Shopify's clock, in whole seconds as Shopify reports updatedAt. */
  time = Math.floor(Date.now() / 1000) * 1000;
  faults = new Map<string, Fault[]>();
  normalising = new Set<string>();
  takenHandles = new Set<string>();
  answerAs = new Map<string, string>();
  echo = true;
  /** Package 6: answers for the media operations, installed by the image suites. */
  extensions: FakeExtension[] = [];
  private echoes: FakeProduct[] = [];
  /** Called before each call is answered; may change the stores or the database. */
  before?: (call: Call) => void | Promise<void>;

  reset() {
    this.time = Math.floor(Date.now() / 1000) * 1000;
    this.stores.clear();
    this.owner.clear();
    this.calls = [];
    this.faults.clear();
    this.normalising.clear();
    this.takenHandles.clear();
    this.answerAs.clear();
    this.echo = true;
    this.before = undefined;
  }
  tick() {
    this.time += 1000;
    return this.time;
  }
  product(shop: string, fields: Partial<FakeProduct> = {}) {
    const n = ++numbers;
    const product: FakeProduct = {
      id: `gid://shopify/Product/${n}`,
      title: "Hat",
      handle: `hat-${n}`,
      status: "ACTIVE",
      descriptionHtml: "<p>Warm</p>",
      vendor: "Acme",
      productType: "Hats",
      tags: [],
      seoTitle: null,
      seoDescription: null,
      categoryId: null,
      updatedAt: this.tick(),
      stock: 10,
      variants: [
        {
          id: `gid://shopify/ProductVariant/${n}`,
          size: "M",
          item: `gid://shopify/InventoryItem/${n}`,
        },
      ],
      ...fields,
    };
    if (!this.stores.has(shop)) this.stores.set(shop, new Map());
    this.stores.get(shop)!.set(product.id, product);
    this.owner.set(product.id, shop);
    return product;
  }
  get(shop: string, id: string) {
    return this.stores.get(shop)?.get(id);
  }
  /** The next mutation of this name meets this fault. */
  fault(operation: string, fault: Fault) {
    this.faults.set(operation, [...(this.faults.get(operation) ?? []), fault]);
  }
  /** Reads and writes that named a GID in another store than the one the call went to. */
  crossed() {
    return this.calls.filter((call) => {
      const ids = [call.variables.id, ...((call.variables.ids as unknown[]) ?? [])];
      const product = call.variables.product as { id?: string } | undefined;
      if (product?.id) ids.push(product.id);
      return ids.some(
        (id) =>
          typeof id === "string" &&
          this.owner.has(id) &&
          this.owner.get(id) !== call.shop,
      );
    });
  }
  mutations(name?: string) {
    return this.calls.filter((call) =>
      name ? call.operation === name : MUTATIONS.has(call.operation),
    );
  }

  /** A person edits a product in the admin; Shopify sends products/update unless told not to. */
  async edit(
    shop: string,
    id: string,
    patch: Partial<FakeProduct>,
    deliver = true,
  ) {
    const product = this.get(shop, id)!;
    Object.assign(product, patch, { updatedAt: patch.updatedAt ?? this.tick() });
    if (deliver) await this.deliver(shop, product);
  }
  /** A sale: stock moves and updatedAt with it, as a real order moves it. */
  async sell(shop: string, id: string) {
    const product = this.get(shop, id)!;
    product.stock -= 1;
    product.updatedAt = this.tick();
    await this.deliver(shop, product);
  }
  catalogHash(product: FakeProduct) {
    return createHash("sha256")
      .update(
        JSON.stringify([
          product.title,
          product.handle,
          product.status,
          product.descriptionHtml,
          product.vendor,
          product.productType,
          [...product.tags].sort(),
          product.seoTitle,
          product.seoDescription,
          product.categoryId,
          // Package 6: media ids and alt, and each variant's image, as the real hash.
          (product.media ?? []).map((media) => [media.id, media.alt]),
          product.variants.map((variant) => variant.media ?? null),
        ]),
      )
      .digest("hex")
      .slice(0, 16);
  }
  deliver(shop: string, product: FakeProduct) {
    return prisma.webhookEvent.create({
      data: {
        shopDomain: shop,
        deliveryId: randomUUID(),
        topic: "PRODUCTS_UPDATE",
        status: "RECEIVED",
        resourceId: product.id,
        signedUpdatedAt: new Date(product.updatedAt),
        catalogHash: this.catalogHash(product),
        stockHash: `stock-${product.stock}`,
      },
    });
  }

  node(product: FakeProduct) {
    return {
      id: product.id,
      title: product.title,
      handle: product.handle,
      status: product.status,
      descriptionHtml: product.descriptionHtml,
      vendor: product.vendor,
      productType: product.productType,
      tags: [...product.tags],
      updatedAt: new Date(product.updatedAt).toISOString(),
      seo: { title: product.seoTitle, description: product.seoDescription },
      category: product.categoryId ? { id: product.categoryId } : null,
    };
  }

  async request(
    shop: string,
    document: string,
    variables: Record<string, unknown> = {},
    options: GateRequest = {},
  ): Promise<unknown> {
    const operation = /(?:query|mutation)\s+(\w+)/.exec(document)?.[1] ?? "";
    const call = { shop, operation, variables, options };
    // The gates exactly as shopifyRequest applies them, before any network call.
    const verdict = requiredGates(document, variables, options);
    if ("refused" in verdict)
      throw new SyncError("UNKNOWN_MUTATION", "Not a SyncPilot mutation.");
    if (verdict.write) {
      const closed = closedGate(verdict.gates);
      if (closed) throw new SyncError(GATE_CODES[closed], GATE_MESSAGES[closed]);
    }
    this.calls.push(call);
    await this.before?.(call);
    const store = this.stores.get(shop) ?? new Map<string, FakeProduct>();
    const answeredFor = this.answerAs.get(shop) ?? shop;
    for (const extension of this.extensions) {
      const answer = await extension(call, store);
      if (answer !== undefined) return answer;
    }
    if (DELETE_MUTATIONS.has(operation))
      throw new Error(`A delete was sent: ${operation}`);
    if (MUTATIONS.has(operation)) {
      const fault = this.faults.get(operation)?.shift();
      if (fault === "lostRequest")
        throw new SyncError(
          "UNKNOWN_OUTCOME",
          "The mutation outcome is uncertain.",
          false,
          true,
        );
      if (fault === "refused") {
        const key =
          operation === "SyncPilotProductFields"
            ? "productUpdate"
            : operation === "SyncPilotTagsAdd"
              ? "tagsAdd"
              : "tagsRemove";
        return {
          [key]: {
            product: null,
            node: null,
            userErrors: [{ field: ["x"], message: "Refused" }],
          },
        };
      }
      const answer = this.mutate(store, operation, variables);
      for (const product of this.echoes.splice(0))
        await this.deliver(this.owner.get(product.id)!, product);
      if (fault === "lostResponse")
        throw new SyncError(
          "UNKNOWN_OUTCOME",
          "The mutation outcome is uncertain.",
          false,
          true,
        );
      return answer;
    }
    switch (operation) {
      case "SyncPilotProductCore": {
        const product = store.get(String(variables.id));
        return {
          shop: { myshopifyDomain: answeredFor },
          product: product ? this.node(product) : null,
        };
      }
      case "SyncPilotProductMedia": {
        const product = store.get(String(variables.id));
        return {
          product: product
            ? {
                id: product.id,
                media: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              }
            : null,
        };
      }
      case "SyncPilotProductVariants": {
        const product = store.get(String(variables.id));
        return {
          product: product
            ? {
                id: product.id,
                variants: {
                  nodes: product.variants.map((variant) => ({
                    id: variant.id,
                    selectedOptions: [{ name: "Size", value: variant.size }],
                    inventoryItem: { id: variant.item, tracked: true },
                  })),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              }
            : null,
        };
      }
      case "SyncPilotNewProductClassify": {
        // Package 4's new-product path: a product no link holds is classified live.
        const product = store.get(String(variables.id));
        return {
          product: product
            ? {
                id: product.id,
                createdAt: new Date(product.updatedAt).toISOString(),
                updatedAt: new Date(product.updatedAt).toISOString(),
                handle: product.handle,
                title: product.title,
                status: product.status,
                isGiftCard: !!product.giftCard,
                combinedListingRole: null,
                hasVariantsThatRequiresComponents: false,
                requiresSellingPlan: false,
                variantsCount: { count: product.variants.length, precision: "EXACT" },
                marker: null,
                variants: {
                  nodes: product.variants.map((variant) => ({
                    id: variant.id,
                    sku: null,
                    selectedOptions: [{ name: "Size", value: variant.size }],
                  })),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              }
            : null,
        };
      }
      case "SyncPilotStockRead":
        return {
          nodes: (variables.itemIds as string[]).map((id) => ({
            id,
            tracked: true,
            inventoryLevel: null,
          })),
        };
      case "SyncPilotProductExists":
        return {
          shop: { myshopifyDomain: answeredFor },
          nodes: (variables.ids as string[]).map((id) =>
            store.has(id) ? { id, title: store.get(id)!.title } : null,
          ),
        };
      case "SyncPilotProductSweepPage": {
        const all = [...store.values()].sort((x, y) => x.id.localeCompare(y.id));
        const at = variables.after ? Number(variables.after) : 0;
        const page = all.slice(at, at + 250);
        return {
          shop: { myshopifyDomain: answeredFor },
          productsCount: { count: all.length, precision: "EXACT" },
          products: {
            nodes: page.map((product) => ({
              id: product.id,
              updatedAt: new Date(product.updatedAt).toISOString(),
            })),
            pageInfo: {
              hasNextPage: at + 250 < all.length,
              endCursor: String(at + 250),
            },
          },
        };
      }
      case "SyncPilotChangedProducts": {
        const since = /updated_at:>'([^']+)'/.exec(String(variables.query))?.[1];
        const from = since ? Date.parse(since) : 0;
        const nodes = [...store.values()]
          .filter((product) => product.updatedAt > from)
          .sort((x, y) => x.updatedAt - y.updatedAt)
          .map((product) => ({
            id: product.id,
            handle: product.handle,
            status: product.status,
            updatedAt: new Date(product.updatedAt).toISOString(),
          }));
        return {
          products: {
            nodes,
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      }
    }
    throw new Error(`The fake does not answer ${operation}`);
  }

  private mutate(
    store: Map<string, FakeProduct>,
    operation: string,
    variables: Record<string, unknown>,
  ) {
    if (operation === "SyncPilotProductFields") {
      const input = variables.product as Record<string, unknown>;
      const product = store.get(String(input.id));
      if (!product)
        return {
          productUpdate: {
            product: null,
            userErrors: [{ field: ["id"], message: "Product does not exist" }],
          },
        };
      if (
        typeof input.handle === "string" &&
        this.takenHandles.has(input.handle)
      )
        return {
          productUpdate: {
            product: null,
            userErrors: [
              { field: ["handle"], message: "Handle has already been taken" },
            ],
          },
        };
      for (const field of [
        "title",
        "handle",
        "status",
        "descriptionHtml",
        "vendor",
        "productType",
      ] as const)
        if (typeof input[field] === "string")
          product[field] = input[field] as string;
      // SEOInput as one object that replaces both sub-fields: the cautious reading until
      // T8 says otherwise, so a sub-field left out is cleared.
      if (input.seo && typeof input.seo === "object") {
        const seo = input.seo as { title?: string; description?: string };
        product.seoTitle = seo.title || null;
        product.seoDescription = seo.description || null;
      }
      if (typeof input.category === "string") product.categoryId = input.category;
      if (this.normalising.has(this.owner.get(product.id)!))
        product.descriptionHtml = product.descriptionHtml.trim();
      product.updatedAt = this.tick();
      if (this.echo) this.echoes.push(product);
      return {
        productUpdate: {
          product: { ...this.node(product), media: { nodes: [] } },
          userErrors: [],
        },
      };
    }
    const key = operation === "SyncPilotTagsAdd" ? "tagsAdd" : "tagsRemove";
    const product = store.get(String(variables.id));
    if (!product)
      return {
        [key]: {
          node: null,
          userErrors: [{ field: ["id"], message: "Product does not exist" }],
        },
      };
    const tags = new Set(product.tags);
    for (const tag of variables.tags as string[])
      if (key === "tagsAdd") tags.add(tag);
      else tags.delete(tag);
    product.tags = [...tags];
    product.updatedAt = this.tick();
    if (this.echo) this.echoes.push(product);
    return {
      [key]: {
        node: {
          id: product.id,
          tags: [...product.tags],
          updatedAt: new Date(product.updatedAt).toISOString(),
        },
        userErrors: [],
      },
    };
  }
}

export const fake = new FakeShopify();
