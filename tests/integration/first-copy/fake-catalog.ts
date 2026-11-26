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
import { FakeShopify as StockFake } from "../two-store/fake-shopify";

/**
 * The catalog side of the stateful two-store fake (WPAS-v2 section 13), for the first
 * copy and new products: each store's products with variants, images, markers and
 * publications, its locations, sales channels and the pair id definition, answering
 * package 4's operations as the 2026-10 documents describe them. Stock operations go
 * to the stock fake it extends, so a copy's keys seed and write against real levels.
 * Gates are checked as shopifyRequest checks them. Faults: a lost request or response
 * on the next create, a refused create, an asynchronous create, images that stay
 * processing or fail, levels created at every location (T6), and the app's own echoes.
 * Package 7's delete and the twin's levels at every location are answered too, so the
 * delete flow runs against copies the app made, and package 5's three variant mutations,
 * so passes run on copied products; a person adds, edits and removes variants with
 * addVariant, editVariant and removeVariant. Package 6's image add (productUpdate with
 * media) is answered too: the image is PROCESSING until polled, with the stamp of the
 * picture its URL names.
 */
export type CatVariant = {
  id: string;
  sku: string | null;
  barcodes: { value: string; type?: string }[];
  price: string;
  compareAtPrice: string | null;
  taxable: boolean;
  inventoryPolicy: string;
  position: number;
  updatedAt: number;
  options: [string, string][];
  mediaId: string | null;
  item: string;
  tracked: boolean;
  requiresShipping: boolean;
  weight: { value: number; unit: string } | null;
  cost: string | null;
  country: string | null;
  hs: string | null;
};
export type CatMedia = {
  id: string;
  alt: string;
  status: "READY" | "PROCESSING" | "FAILED";
  url: string;
  width: number;
  height: number;
  fileSize: number;
  contentType: "IMAGE" | "VIDEO";
  errorCode?: string;
  createdAt: number;
};
export type CatProduct = {
  id: string;
  shop: string;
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
  createdAt: number;
  updatedAt: number;
  giftCard: boolean;
  combinedListingRole: string | null;
  requiresComponents: boolean;
  sellingPlanOnly: boolean;
  linkedOption: boolean;
  options: { name: string; values: string[] }[];
  variants: CatVariant[];
  media: CatMedia[];
  marker: string | null;
  publications: Set<string>;
};
type Shop = {
  currency: string;
  development: boolean;
  scopes: string[];
  definition: { type: string; unique?: boolean } | null;
  locations: {
    id: string;
    name: string;
    isActive: boolean;
    fulfillsOnlineOrders: boolean;
    isFulfillmentService: boolean;
  }[];
  publications: { id: string; title: string | null }[];
};
export type CatalogCall = {
  shop: string;
  operation: string;
  variables: Record<string, unknown>;
  options: GateRequest;
};
type CreateFault =
  | { kind: "lostRequest" }
  | { kind: "lostResponse" }
  | { kind: "refuse"; code: string };

const STOCK_OPS = new Set([
  "SyncPilotStockRead",
  "SyncPilotStockApply",
  "SyncPilotStockActivate",
  "SyncPilotStockHistoryLink",
]);
const ALL_SCOPES = [
  "read_products",
  "write_products",
  "read_inventory",
  "write_inventory",
  "read_locations",
  "write_files",
  "read_publications",
  "write_publications",
];
const operationOf = (document: string) =>
  /\b(?:query|mutation)\s+([_A-Za-z][_0-9A-Za-z]*)/.exec(document)?.[1] ?? "";
const iso = (ms: number) => new Date(ms).toISOString();
const page = <T>(all: T[], after: unknown, size: number) => {
  const at = typeof after === "string" ? Number(after) : 0;
  return {
    nodes: all.slice(at, at + size),
    pageInfo: { hasNextPage: at + size < all.length, endCursor: String(at + size) },
  };
};

let numbers = 9_000_000;
export class CatalogFake extends StockFake {
  catalog = new Map<string, Map<string, CatProduct>>();
  shops = new Map<string, Shop>();
  catalogCalls: CatalogCall[] = [];
  createFaults: CreateFault[] = [];
  /** T6: productSet also creates a level at every location of the store, at 0. */
  createLevels = false;
  /** What an image the app adds becomes when polled. */
  mediaOutcome: "READY" | "FAILED" | "STAYS" = "READY";
  echo = true;
  /** Asynchronous creates waiting for their first poll. */
  operations = new Map<string, () => CatProduct>();
  /** The productDelete calls that reached a store. */
  deletes() {
    return this.catalogCalls.filter((call) => call.operation === "SyncPilotProductDelete");
  }
  /** Called before each catalog call is answered. */
  beforeCall?: (call: CatalogCall) => void | Promise<void>;

  reset() {
    super.reset();
    this.catalog.clear();
    this.shops.clear();
    this.catalogCalls = [];
    this.createFaults = [];
    this.createLevels = false;
    this.mediaOutcome = "READY";
    this.echo = true;
    this.operations.clear();
    this.beforeCall = undefined;
  }

  /** A store with one online-order location and an Online Store sales channel. */
  shop(shop: string, overrides: Partial<Shop> = {}) {
    const n = ++numbers;
    const setup: Shop = {
      currency: "USD",
      development: true,
      scopes: [...ALL_SCOPES],
      definition: { type: "id" },
      locations: [
        {
          id: `gid://shopify/Location/${n}`,
          name: `Warehouse ${n}`,
          isActive: true,
          fulfillsOnlineOrders: true,
          isFulfillmentService: false,
        },
      ],
      publications: [{ id: `gid://shopify/Publication/${n}`, title: "Online Store" }],
      ...overrides,
    };
    this.shops.set(shop, setup);
    this.store(shop);
    for (const location of setup.locations)
      this.store(shop).locations.set(location.id, { active: location.isActive });
    if (!this.catalog.has(shop)) this.catalog.set(shop, new Map());
    return setup;
  }
  location(shop: string) {
    return this.shops.get(shop)!.locations[0].id;
  }
  publication(shop: string, title = "Online Store") {
    return this.shops.get(shop)!.publications.find((p) => p.title === title)!.id;
  }

  /** A product a person made, with its stock at the store's first location. */
  product(
    shop: string,
    fields: Partial<Omit<CatProduct, "variants" | "media" | "publications">> & {
      variants?: (Partial<CatVariant> & { stock?: number })[];
      images?: number;
      publications?: string[];
    } = {},
  ) {
    const n = ++numbers;
    const now = this.now();
    const id = `gid://shopify/Product/${n}`;
    const media: CatMedia[] = Array.from({ length: fields.images ?? 0 }, (_, i) => ({
      id: `gid://shopify/MediaImage/${n}${i}`,
      alt: `Image ${i + 1}`,
      status: "READY",
      url: `https://cdn.shopify.com/s/files/1/origin/products/hat-${n}-${i}.jpg?v=1`,
      width: 800 + i,
      height: 600,
      fileSize: 1000 + i,
      contentType: "IMAGE",
      createdAt: now,
    }));
    const specs = fields.variants ?? [{}];
    const variants: CatVariant[] = specs.map((spec, index) => ({
      id: `gid://shopify/ProductVariant/${n}${index}`,
      sku: `SKU-${n}-${index}`,
      barcodes: [],
      price: "10.00",
      compareAtPrice: null,
      taxable: true,
      inventoryPolicy: "DENY",
      position: index + 1,
      updatedAt: now,
      options: [["Size", ["S", "M", "L", "XL"][index] ?? `V${index}`]],
      mediaId: null,
      item: `gid://shopify/InventoryItem/${n}${index}`,
      tracked: true,
      requiresShipping: true,
      weight: { value: 100, unit: "GRAMS" },
      cost: "4.50",
      country: "CA",
      hs: "650500",
      ...spec,
    }));
    const product: CatProduct = {
      id,
      shop,
      title: `Hat ${n}`,
      handle: `hat-${n}`,
      status: "ACTIVE",
      descriptionHtml: "<p>Warm</p>",
      vendor: "Acme",
      productType: "Hats",
      tags: [],
      seoTitle: null,
      seoDescription: null,
      categoryId: null,
      createdAt: now,
      updatedAt: now,
      giftCard: false,
      combinedListingRole: null,
      requiresComponents: false,
      sellingPlanOnly: false,
      linkedOption: false,
      marker: null,
      ...fields,
      options: [
        {
          name: "Size",
          values: [...new Set(variants.map((v) => v.options[0][1]))],
        },
      ],
      variants,
      media,
      publications: new Set(fields.publications ?? []),
    } as CatProduct;
    if (!this.catalog.has(shop)) this.catalog.set(shop, new Map());
    this.catalog.get(shop)!.set(id, product);
    const location = this.shops.get(shop)?.locations[0]?.id;
    specs.forEach((spec, index) => {
      const variant = variants[index];
      if (!variant.tracked) {
        this.store(shop).items.set(variant.item, { tracked: false, product: id });
        return;
      }
      if (location)
        this.stock(shop, variant.item, location, spec.stock ?? 10, { product: id });
      else this.store(shop).items.set(variant.item, { tracked: true, product: id });
    });
    return product;
  }
  get(shop: string, id: string) {
    return this.catalog.get(shop)?.get(id);
  }
  products(shop: string) {
    return [...(this.catalog.get(shop)?.values() ?? [])];
  }
  creates(shop?: string) {
    return this.catalogCalls.filter(
      (call) =>
        call.operation === "SyncPilotProductSet" && (!shop || call.shop === shop),
    );
  }
  /** Reads and writes that named a product of another store than the one asked. */
  crossed() {
    const owner = new Map<string, string>();
    for (const [shop, products] of this.catalog)
      for (const product of products.values()) owner.set(product.id, shop);
    return this.catalogCalls.filter((call) => {
      const ids = [call.variables.id, ...((call.variables.ids as unknown[]) ?? [])];
      return ids.some(
        (id) =>
          typeof id === "string" && owner.has(id) && owner.get(id) !== call.shop,
      );
    });
  }

  catalogHash(product: CatProduct) {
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
          product.variants.map((v) => [v.sku, v.price]),
        ]),
      )
      .digest("hex")
      .slice(0, 16);
  }
  /** The products/* delivery a change causes, as the route stores it. */
  async deliverProduct(
    shop: string,
    product: CatProduct | { id: string },
    topic = "PRODUCTS_UPDATE",
  ) {
    const full = "title" in product ? product : null;
    await prisma.webhookEvent.create({
      data: {
        shopDomain: shop,
        deliveryId: randomUUID(),
        topic,
        status: "RECEIVED",
        resourceId: product.id,
        signedUpdatedAt: full ? new Date(full.updatedAt) : null,
        catalogHash: full ? this.catalogHash(full) : null,
        stockHash: full ? `stock-${full.updatedAt}` : null,
      },
    });
  }
  /** The variant mutations (package 5) that reached a store. */
  variantWrites(shop?: string) {
    return this.catalogCalls.filter(
      (call) =>
        ["SyncPilotVariantsUpdate", "SyncPilotVariantsCreate", "SyncPilotVariantsDelete"].includes(
          call.operation,
        ) &&
        (!shop || call.shop === shop),
    );
  }
  /** A person adds a variant in the admin, stocked at the store's first location. */
  addVariant(
    shop: string,
    productId: string,
    spec: Partial<CatVariant> & { size: string; stock?: number },
  ) {
    const product = this.get(shop, productId)!;
    const n = ++numbers;
    const now = this.now();
    const { size, stock, ...fields } = spec;
    const variant: CatVariant = {
      id: `gid://shopify/ProductVariant/${n}`,
      sku: `SKU-${n}`,
      barcodes: [],
      price: "10.00",
      compareAtPrice: null,
      taxable: true,
      inventoryPolicy: "DENY",
      position: product.variants.length + 1,
      updatedAt: now,
      options: [[product.options[0].name, size]],
      mediaId: null,
      item: `gid://shopify/InventoryItem/${n}`,
      tracked: true,
      requiresShipping: true,
      weight: { value: 100, unit: "GRAMS" },
      cost: null,
      country: null,
      hs: null,
      ...fields,
    };
    product.variants.push(variant);
    if (!product.options[0].values.includes(size)) product.options[0].values.push(size);
    product.updatedAt = now;
    const location = this.shops.get(shop)?.locations[0]?.id;
    if (variant.tracked && location)
      this.stock(shop, variant.item, location, stock ?? 5, { product: product.id });
    else this.store(shop).items.set(variant.item, { tracked: variant.tracked, product: product.id });
    return variant;
  }
  /** A person edits one variant's fields in the admin. */
  editVariant(shop: string, productId: string, variantId: string, patch: Partial<CatVariant>) {
    const product = this.get(shop, productId)!;
    const variant = product.variants.find((v) => v.id === variantId)!;
    Object.assign(variant, patch);
    variant.updatedAt = product.updatedAt = this.now();
    return variant;
  }
  /** A person removes one variant in the admin. */
  removeVariant(shop: string, productId: string, variantId: string) {
    const product = this.get(shop, productId)!;
    const variant = product.variants.find((v) => v.id === variantId)!;
    product.variants = product.variants.filter((v) => v.id !== variantId);
    const value = variant.options[0][1];
    if (!product.variants.some((v) => v.options[0][1] === value))
      product.options[0].values = product.options[0].values.filter((v) => v !== value);
    this.store(shop).items.delete(variant.item);
    product.updatedAt = this.now();
  }

  /** A person deletes a product in the admin. */
  async remove(shop: string, id: string, deliver = true) {
    this.catalog.get(shop)?.delete(id);
    if (deliver) await this.deliverProduct(shop, { id }, "PRODUCTS_DELETE");
  }

  private core(product: CatProduct) {
    return {
      id: product.id,
      title: product.title,
      handle: product.handle,
      status: product.status,
      descriptionHtml: product.descriptionHtml,
      vendor: product.vendor,
      productType: product.productType,
      tags: [...product.tags],
      templateSuffix: null,
      createdAt: iso(product.createdAt),
      updatedAt: iso(product.updatedAt),
      publishedAt: null,
      isGiftCard: product.giftCard,
      combinedListingRole: product.combinedListingRole,
      hasVariantsThatRequiresComponents: product.requiresComponents,
      requiresSellingPlan: product.sellingPlanOnly,
      hasOnlyDefaultVariant: false,
      variantsCount: { count: product.variants.length, precision: "EXACT" },
      mediaCount: { count: product.media.length, precision: "EXACT" },
      seo: { title: product.seoTitle, description: product.seoDescription },
      category: product.categoryId ? { id: product.categoryId } : null,
      options: product.options.map((option, index) => ({
        id: `gid://shopify/ProductOption/${product.id.split("/").pop()}${index}`,
        name: option.name,
        position: index + 1,
        linkedMetafield: product.linkedOption ? { namespace: "x", key: "y" } : null,
        optionValues: option.values.map((value) => ({
          id: `gid://shopify/ProductOptionValue/${value}`,
          name: value,
          hasVariants: product.variants.some((v) =>
            v.options.some(([n, val]) => n === option.name && val === value),
          ),
        })),
      })),
      marker: product.marker ? { value: product.marker } : null,
    };
  }
  private variantNode(variant: CatVariant) {
    return {
      id: variant.id,
      title: variant.options.map(([, v]) => v).join(" / "),
      sku: variant.sku,
      barcodes: { nodes: variant.barcodes, pageInfo: { hasNextPage: false } },
      price: variant.price,
      compareAtPrice: variant.compareAtPrice,
      taxable: variant.taxable,
      inventoryPolicy: variant.inventoryPolicy,
      position: variant.position,
      updatedAt: iso(variant.updatedAt),
      requiresComponents: false,
      selectedOptions: variant.options.map(([name, value]) => ({
        name,
        value,
        optionValue: { id: `gid://shopify/ProductOptionValue/${value}` },
      })),
      media: { nodes: variant.mediaId ? [{ id: variant.mediaId }] : [] },
      inventoryItem: {
        id: variant.item,
        tracked: variant.tracked,
        requiresShipping: variant.requiresShipping,
        updatedAt: iso(variant.updatedAt),
        unitCost: variant.cost ? { amount: variant.cost } : null,
        countryCodeOfOrigin: variant.country,
        harmonizedSystemCode: variant.hs,
        measurement: { weight: variant.weight },
      },
    };
  }
  private mediaNode(media: CatMedia) {
    const ready = media.status === "READY";
    return {
      id: media.id,
      alt: media.alt,
      mediaContentType: media.contentType,
      status: media.status,
      mediaErrors: media.errorCode ? [{ code: media.errorCode, details: null, message: "x" }] : [],
      createdAt: iso(media.createdAt),
      updatedAt: iso(media.createdAt),
      fileStatus: media.status,
      fileErrors: [],
      image: ready ? { url: media.url, width: media.width, height: media.height, altText: media.alt } : null,
      mimeType: "image/jpeg",
      originalSource: { fileSize: media.fileSize },
    };
  }

  async request(
    shop: string,
    document: string,
    variables: Record<string, unknown> = {},
    options: GateRequest & { lane?: string } = {},
  ): Promise<unknown> {
    const operation = operationOf(document);
    if (STOCK_OPS.has(operation))
      return super.request(shop, document, variables, options);
    const verdict = requiredGates(document, variables, options);
    if ("refused" in verdict)
      throw new SyncError("UNKNOWN_MUTATION", "Not a SyncPilot mutation.");
    if (verdict.write) {
      const closed = closedGate(verdict.gates);
      if (closed) throw new SyncError(GATE_CODES[closed], GATE_MESSAGES[closed]);
    }
    const call: CatalogCall = { shop, operation, variables, options };
    this.catalogCalls.push(call);
    await this.beforeCall?.(call);
    const setup = this.shops.get(shop);
    if (!setup) throw new SyncError("UNINSTALLED", "The shop installation is inactive.");
    if (this.store(shop).down)
      throw new SyncError(
        verdict.write ? "UNKNOWN_OUTCOME" : "NETWORK_TIMEOUT",
        "Shopify did not respond.",
        !verdict.write,
        verdict.write,
      );
    const products = this.catalog.get(shop) ?? new Map<string, CatProduct>();
    const all = [...products.values()].sort((x, y) => x.id.localeCompare(y.id));
    switch (operation) {
      case "SyncPilotPreflight":
        return {
          shop: {
            id: `gid://shopify/Shop/${shop}`,
            myshopifyDomain: shop,
            currencyCode: setup.currency,
            plan: { partnerDevelopment: setup.development, shopifyPlus: false, publicDisplayName: "Development" },
            resourceLimits: { locationLimit: 10, maxProductOptions: 3, maxProductVariants: 2048 },
          },
          productVariantsCount: {
            count: all.reduce((sum, p) => sum + p.variants.length, 0),
            precision: "EXACT",
          },
          productsCount: { count: all.length, precision: "EXACT" },
          currentAppInstallation: {
            accessScopes: setup.scopes.map((handle) => ({ handle })),
          },
        };
      case "SyncPilotSwitchOnLocations":
        return {
          locations: page(
            setup.locations.map((location) => ({
              ...location,
              activatable: true,
              deactivatable: true,
              hasActiveInventory: true,
              shipsInventory: true,
            })),
            variables.after,
            100,
          ),
        };
      case "SyncPilotPublications":
        return {
          publications: page(
            setup.publications.map((publication) => ({
              id: publication.id,
              supportsFuturePublishing: true,
              autoPublish: false,
              catalog: publication.title
                ? { id: `${publication.id}/catalog`, title: publication.title }
                : null,
            })),
            variables.after,
            50,
          ),
        };
      case "SyncPilotPairIdDefinition":
        return {
          metafieldDefinition: setup.definition
            ? {
                id: "gid://shopify/MetafieldDefinition/1",
                namespace: "app--1",
                key: "sync_id",
                type: { name: setup.definition.type },
                capabilities: {
                  uniqueValues: { enabled: setup.definition.unique ?? setup.definition.type === "id" },
                },
              }
            : null,
        };
      case "SyncPilotShop":
        return { shop: { id: `gid://shopify/Shop/${shop}`, currencyCode: setup.currency } };
      case "SyncPilotProducts":
        return {
          products: page(
            all.map((p) => ({
              id: p.id,
              title: p.title,
              status: p.status,
              handle: p.handle,
              descriptionHtml: p.descriptionHtml,
              vendor: p.vendor,
              productType: p.productType,
              tags: p.tags,
              updatedAt: iso(p.updatedAt),
              seo: { title: p.seoTitle, description: p.seoDescription },
            })),
            variables.after,
            100,
          ),
        };
      case "SyncPilotVariants":
        return {
          productVariants: page(
            all.flatMap((p) =>
              p.variants.map((v) => ({
                id: v.id,
                sku: v.sku,
                barcodes: { nodes: v.barcodes.map((b) => ({ value: b.value })) },
                price: v.price,
                compareAtPrice: v.compareAtPrice,
                taxable: v.taxable,
                inventoryPolicy: v.inventoryPolicy,
                selectedOptions: v.options.map(([name, value]) => ({ name, value })),
                product: { id: p.id },
                inventoryItem: { id: v.item, tracked: v.tracked },
              })),
            ),
            variables.after,
            100,
          ),
        };
      case "SyncPilotLocations":
        return {
          locations: page(
            setup.locations.map(({ id, name, isActive }) => ({ id, name, isActive })),
            variables.after,
            100,
          ),
        };
      case "SyncPilotPreviewProducts":
        return {
          products: page(
            all.map((p) => ({
              id: p.id,
              isGiftCard: p.giftCard,
              combinedListingRole: p.combinedListingRole,
              hasVariantsThatRequiresComponents: p.requiresComponents,
              requiresSellingPlan: p.sellingPlanOnly,
              variantsCount: { count: p.variants.length, precision: "EXACT" },
              options: p.options.map(() => ({
                linkedMetafield: p.linkedOption ? { namespace: "x", key: "y" } : null,
              })),
              otherMedia: {
                nodes: p.media
                  .filter((m) => m.contentType !== "IMAGE")
                  .slice(0, 1)
                  .map((m) => ({ id: m.id, mediaContentType: m.contentType })),
              },
              resourcePublicationsV2: {
                nodes: [...p.publications].map((id) => ({ publication: { id } })),
              },
            })),
            variables.after,
            20,
          ),
        };
      case "SyncPilotProductCore": {
        const product = products.get(String(variables.id));
        return { shop: { myshopifyDomain: shop }, product: product ? this.core(product) : null };
      }
      case "SyncPilotProductVariants": {
        const product = products.get(String(variables.id));
        return {
          product: product
            ? {
                id: product.id,
                variants: page(
                  product.variants.map((v) => this.variantNode(v)),
                  variables.after,
                  Number(variables.first ?? 50),
                ),
              }
            : null,
        };
      }
      case "SyncPilotProductMedia": {
        const product = products.get(String(variables.id));
        return {
          product: product
            ? {
                id: product.id,
                media: page(
                  product.media.map((m) => this.mediaNode(m)),
                  variables.after,
                  Number(variables.first ?? 50),
                ),
              }
            : null,
        };
      }
      case "SyncPilotProductExists":
        return {
          shop: { myshopifyDomain: shop },
          nodes: (variables.ids as string[]).map((id) => {
            const product = products.get(id);
            return product
              ? { id, title: product.title, status: product.status, updatedAt: iso(product.updatedAt) }
              : null;
          }),
        };
      case "SyncPilotProductByPairId": {
        const identifier = variables.identifier as {
          customId?: { value: string };
          handle?: string;
        };
        const found = identifier.customId
          ? all.find((p) => p.marker === identifier.customId!.value)
          : all.find((p) => p.handle === identifier.handle);
        return {
          productByIdentifier: found
            ? { id: found.id, handle: found.handle, updatedAt: iso(found.updatedAt) }
            : null,
        };
      }
      case "SyncPilotNewProductClassify": {
        const product = products.get(String(variables.id));
        if (!product) return { product: null };
        return {
          product: {
            id: product.id,
            createdAt: iso(product.createdAt),
            updatedAt: iso(product.updatedAt),
            handle: product.handle,
            title: product.title,
            status: product.status,
            isGiftCard: product.giftCard,
            combinedListingRole: product.combinedListingRole,
            hasVariantsThatRequiresComponents: product.requiresComponents,
            requiresSellingPlan: product.sellingPlanOnly,
            variantsCount: { count: product.variants.length, precision: "EXACT" },
            marker: product.marker ? { value: product.marker } : null,
            variants: page(
              product.variants.map((v) => ({
                id: v.id,
                sku: v.sku,
                selectedOptions: v.options.map(([name, value]) => ({ name, value })),
              })),
              null,
              50,
            ),
          },
        };
      }
      case "SyncPilotVariantsBySku": {
        // The search is fuzzy: a SKU containing the asked one matches, in any case.
        const asked = [...String(variables.query).matchAll(/sku:"((?:[^"\\]|\\.)*)"/g)].map(
          (m) => m[1].replace(/\\(.)/g, "$1").toLowerCase(),
        );
        const found = all.flatMap((p) =>
          p.variants
            .filter((v) => v.sku && asked.some((sku) => v.sku!.toLowerCase().includes(sku)))
            .map((v) => ({
              id: v.id,
              sku: v.sku,
              product: { id: p.id, handle: p.handle },
              inventoryItem: { id: v.item, tracked: v.tracked },
            })),
        );
        return { productVariants: page(found, variables.after, 100) };
      }
      case "SyncPilotProductSet":
        return this.productSet(shop, products, variables);
      case "SyncPilotProductDelete": {
        // Package 7's delete: gone at once; asynchronous above its sizes, with an operation.
        const id = String((variables.input as { id: string }).id);
        if (!products.has(id))
          return {
            productDelete: {
              deletedProductId: null,
              productDeleteOperation: null,
              userErrors: [{ field: ["id"], message: "Product does not exist" }],
            },
          };
        products.delete(id);
        if (this.echo) await this.deliverProduct(shop, { id }, "PRODUCTS_DELETE");
        return {
          productDelete:
            variables.synchronous === false
              ? {
                  deletedProductId: null,
                  productDeleteOperation: {
                    id: `gid://shopify/ProductDeleteOperation/${++numbers}`,
                    status: "CREATED",
                    deletedProductId: null,
                    userErrors: [],
                  },
                  userErrors: [],
                }
              : { deletedProductId: id, productDeleteOperation: null, userErrors: [] },
        };
      }
      case "SyncPilotItemLevels": {
        // One inventory item's levels at every location of its store (the last copy).
        const item = String(variables.id);
        const known = this.store(shop).items.get(item);
        if (!known) return { inventoryItem: null };
        const nodes = [...this.store(shop).levels.entries()]
          .filter(([key]) => key.startsWith(`${item}|`))
          .map(([key, level]) => ({
            id: `gid://shopify/InventoryLevel/${key}`,
            isActive: level.active,
            updatedAt: level.updatedAt.toISOString(),
            location: { id: key.slice(item.length + 1), isActive: true },
            quantities: [
              { name: "available", quantity: level.available, updatedAt: null },
              { name: "on_hand", quantity: level.available + level.committed, updatedAt: null },
              { name: "committed", quantity: level.committed, updatedAt: null },
            ],
          }));
        return {
          inventoryItem: {
            id: item,
            sku: null,
            tracked: known.tracked,
            trackedEditable: { locked: false, reason: null },
            inventoryLevels: page(nodes, variables.after, 50),
          },
        };
      }
      case "SyncPilotProductOperation": {
        const run = this.operations.get(String(variables.id));
        const product = run ? run() : null;
        if (run) this.operations.delete(String(variables.id));
        return {
          productOperation: {
            __typename: "ProductSetOperation",
            id: variables.id,
            status: product ? "COMPLETE" : "ACTIVE",
            product: product
              ? {
                  id: product.id,
                  handle: product.handle,
                  updatedAt: iso(product.updatedAt),
                  descriptionHtml: product.descriptionHtml,
                }
              : null,
            userErrors: [],
          },
        };
      }
      case "SyncPilotProductPublications": {
        const product = products.get(String(variables.id));
        return {
          product: product
            ? {
                id: product.id,
                status: product.status,
                resourcePublicationsV2: {
                  nodes: [...product.publications].map((id) => ({
                    publication: {
                      id,
                      catalog: { title: setup.publications.find((p) => p.id === id)?.title ?? null },
                    },
                    isPublished: true,
                    publishDate: null,
                  })),
                },
              }
            : null,
        };
      }
      case "SyncPilotPublish": {
        const product = products.get(String(variables.id));
        if (!product)
          return { publishablePublish: { publishable: null, userErrors: [{ field: ["id"], message: "Not found" }] } };
        for (const input of variables.input as { publicationId: string }[])
          product.publications.add(input.publicationId);
        return {
          publishablePublish: {
            publishable: { id: product.id, status: product.status },
            userErrors: [],
          },
        };
      }
      case "SyncPilotMediaStatus":
        return {
          nodes: (variables.ids as string[]).map((id) => {
            const media = all.flatMap((p) => p.media).find((m) => m.id === id);
            if (!media) return null;
            if (media.status === "PROCESSING" && this.mediaOutcome !== "STAYS") {
              media.status = this.mediaOutcome;
              if (this.mediaOutcome === "FAILED") media.errorCode = "IMAGE_DOWNLOAD_FAILURE";
            }
            const node = this.mediaNode(media);
            return {
              id: node.id,
              alt: node.alt,
              status: node.status,
              fileStatus: node.fileStatus,
              mediaErrors: node.mediaErrors,
              fileErrors: [],
              image: node.image ? { url: node.image.url, width: node.image.width, height: node.image.height } : null,
              originalSource: node.originalSource,
            };
          }),
        };
      case "SyncPilotProductSweepPage":
        return {
          shop: { myshopifyDomain: shop },
          productsCount: { count: all.length, precision: "EXACT" },
          products: page(
            all.map((p) => ({ id: p.id, updatedAt: iso(p.updatedAt) })),
            variables.after,
            250,
          ),
        };
      case "SyncPilotChangedProducts": {
        const since = /updated_at:>'([^']+)'/.exec(String(variables.query))?.[1];
        const from = since ? Date.parse(since) : 0;
        return {
          products: {
            nodes: all
              .filter((p) => p.updatedAt > from)
              .sort((x, y) => x.updatedAt - y.updatedAt)
              .map((p) => ({ id: p.id, handle: p.handle, status: p.status, updatedAt: iso(p.updatedAt) })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      }
      case "SyncPilotProductFields": {
        const input = variables.product as Record<string, unknown>;
        const product = products.get(String(input.id));
        if (!product)
          return { productUpdate: { product: null, userErrors: [{ field: ["id"], message: "Product does not exist" }] } };
        for (const field of ["title", "handle", "status", "descriptionHtml", "vendor", "productType"] as const)
          if (typeof input[field] === "string") product[field] = input[field] as string;
        // Package 6's add: each image PROCESSING, the stamp of the picture its URL names.
        const added = (variables.media as { originalSource: string; alt?: string }[] | undefined) ?? [];
        for (const entry of added) {
          const n = ++numbers;
          const source = [...this.catalog.values()]
            .flatMap((list) => [...list.values()])
            .flatMap((p) => p.media)
            .find((m) => m.url === entry.originalSource);
          product.media.push({
            id: `gid://shopify/MediaImage/${n}`,
            alt: entry.alt ?? "",
            status: "PROCESSING",
            url: `https://cdn.shopify.com/s/files/1/added/files/image-${n}.jpg?v=1`,
            width: source?.width ?? 640,
            height: source?.height ?? 480,
            fileSize: source?.fileSize ?? 500,
            contentType: "IMAGE",
            createdAt: this.now(),
          });
        }
        product.updatedAt = this.now();
        return {
          productUpdate: {
            product: {
              ...this.core(product),
              media: { nodes: product.media.slice(-5).map((m) => this.mediaNode(m)) },
            },
            userErrors: [],
          },
        };
      }
      case "SyncPilotVariantsUpdate":
      case "SyncPilotVariantsCreate":
      case "SyncPilotVariantsDelete":
        return this.variantWrite(shop, operation, products, variables);
      case "SyncPilotTagsAdd":
      case "SyncPilotTagsRemove": {
        const product = products.get(String(variables.id));
        const key = operation === "SyncPilotTagsAdd" ? "tagsAdd" : "tagsRemove";
        if (!product) return { [key]: { node: null, userErrors: [{ field: ["id"], message: "Product does not exist" }] } };
        const tags = new Set(product.tags);
        for (const tag of variables.tags as string[])
          if (key === "tagsAdd") tags.add(tag);
          else tags.delete(tag);
        product.tags = [...tags];
        product.updatedAt = this.now();
        return { [key]: { node: { id: product.id, tags: product.tags, updatedAt: iso(product.updatedAt) }, userErrors: [] } };
      }
    }
    throw new SyncError("PARTIAL_GRAPHQL_ERROR", `The fake does not answer ${operation}.`);
  }

  /** Package 5's variant mutations, as the 2026-10 documents describe them. */
  private variantWrite(
    shop: string,
    operation: string,
    products: Map<string, CatProduct>,
    variables: Record<string, unknown>,
  ) {
    const product = products.get(String(variables.productId));
    const field = {
      SyncPilotVariantsUpdate: "productVariantsBulkUpdate",
      SyncPilotVariantsCreate: "productVariantsBulkCreate",
      SyncPilotVariantsDelete: "productVariantsBulkDelete",
    }[operation]!;
    const refuse = (code: string) => ({
      [field]: {
        product: null,
        productVariants: null,
        userErrors: [{ code, field: ["id"], message: code }],
      },
    });
    if (!product) return refuse("PRODUCT_DOES_NOT_EXIST");
    const apply = (variant: CatVariant, input: Record<string, unknown>) => {
      if (typeof input.price === "string") variant.price = input.price;
      if (input.compareAtPrice !== undefined)
        variant.compareAtPrice = (input.compareAtPrice as string | null) ?? null;
      if (typeof input.taxable === "boolean") variant.taxable = input.taxable;
      if (typeof input.inventoryPolicy === "string") variant.inventoryPolicy = input.inventoryPolicy;
      if (Array.isArray(input.barcodes))
        variant.barcodes = (input.barcodes as { value: string; type?: string }[]).map((b) => ({
          ...b,
        }));
      const item = input.inventoryItem as Record<string, unknown> | undefined;
      if (item) {
        if (item.sku !== undefined) variant.sku = (item.sku as string) || null;
        if (typeof item.tracked === "boolean") variant.tracked = item.tracked;
        if (typeof item.requiresShipping === "boolean") variant.requiresShipping = item.requiresShipping;
        const weight = (item.measurement as { weight?: { value: number; unit: string } } | undefined)
          ?.weight;
        if (weight) variant.weight = { ...weight };
        if (typeof item.cost === "string") variant.cost = item.cost;
      }
      variant.updatedAt = this.now();
      this.store(shop).items.set(variant.item, { tracked: variant.tracked, product: product.id });
    };
    const written: CatVariant[] = [];
    if (operation === "SyncPilotVariantsUpdate") {
      const inputs = variables.variants as Record<string, unknown>[];
      if (inputs.some((input) => !product.variants.some((v) => v.id === input.id)))
        return refuse("PRODUCT_VARIANT_DOES_NOT_EXIST");
      for (const input of inputs) {
        const variant = product.variants.find((v) => v.id === input.id)!;
        apply(variant, input);
        written.push(variant);
      }
    } else if (operation === "SyncPilotVariantsCreate") {
      for (const input of variables.variants as Record<string, unknown>[]) {
        const values = input.optionValues as { optionName: string; name: string }[];
        const n = ++numbers;
        const variant: CatVariant = {
          id: `gid://shopify/ProductVariant/${n}`,
          sku: null,
          barcodes: [],
          price: "0",
          compareAtPrice: null,
          taxable: true,
          inventoryPolicy: "DENY",
          position: product.variants.length + 1,
          updatedAt: this.now(),
          options: values.map((v) => [v.optionName, v.name] as [string, string]),
          mediaId: null,
          item: `gid://shopify/InventoryItem/${n}`,
          tracked: false,
          requiresShipping: true,
          weight: null,
          cost: null,
          country: null,
          hs: null,
        };
        apply(variant, input);
        product.variants.push(variant);
        for (const value of values) {
          const option = product.options.find((o) => o.name === value.optionName)!;
          if (!option.values.includes(value.name)) option.values.push(value.name);
        }
        written.push(variant);
      }
    } else {
      const ids = variables.variantsIds as string[];
      if (ids.some((id) => !product.variants.some((v) => v.id === id)))
        return refuse("AT_LEAST_ONE_VARIANT_DOES_NOT_BELONG_TO_THE_PRODUCT");
      for (const id of ids)
        this.store(shop).items.delete(product.variants.find((v) => v.id === id)!.item);
      product.variants = product.variants.filter((v) => !ids.includes(v.id));
    }
    product.updatedAt = this.now();
    return {
      [field]: {
        product: { id: product.id, updatedAt: iso(product.updatedAt) },
        ...(operation === "SyncPilotVariantsDelete"
          ? {}
          : { productVariants: written.map((v) => this.variantNode(v)) }),
        userErrors: [],
      },
    };
  }

  private async productSet(
    shop: string,
    products: Map<string, CatProduct>,
    variables: Record<string, unknown>,
  ) {
    const fault = this.createFaults.shift();
    if (fault?.kind === "lostRequest")
      throw new SyncError("UNKNOWN_OUTCOME", "The mutation outcome is uncertain.", false, true);
    if (fault?.kind === "refuse")
      return {
        productSet: {
          product: null,
          productSetOperation: null,
          userErrors: [{ code: fault.code, field: ["input"], message: fault.code }],
        },
      };
    const input = variables.input as Record<string, unknown>;
    const identifier = variables.identifier as { customId?: { key: string; value: string } } | null;
    const customId = identifier?.customId?.value ?? null;
    const metafield = (input.metafields as { value: string }[] | undefined)?.[0];
    if (customId && metafield?.value !== customId)
      return {
        productSet: {
          product: null,
          productSetOperation: null,
          userErrors: [{ code: "METAFIELD_MISMATCH", field: ["input", "metafields"], message: "Mismatch" }],
        },
      };
    const existing = customId
      ? [...products.values()].find((p) => p.marker === customId)
      : undefined;
    // An id-typed definition is unique: a second product may not carry the same value.
    const marker = metafield?.value ?? customId;
    if (!existing && marker && [...products.values()].some((p) => p.marker === marker))
      return {
        productSet: {
          product: null,
          productSetOperation: null,
          userErrors: [{ code: "TAKEN", field: ["input", "metafields"], message: "Value is already taken" }],
        },
      };
    const handle = typeof input.handle === "string" ? input.handle : null;
    if (!existing && handle && [...products.values()].some((p) => p.handle === handle))
      return {
        productSet: {
          product: null,
          productSetOperation: null,
          userErrors: [{ code: "HANDLE_NOT_UNIQUE", field: ["input", "handle"], message: "Handle has already been taken" }],
        },
      };
    const create = () => {
      if (existing) {
        existing.title = String(input.title);
        existing.updatedAt = this.now();
        return existing;
      }
      return this.createProduct(shop, products, input, marker ?? null);
    };
    if (variables.synchronous === false) {
      const id = `gid://shopify/ProductSetOperation/${++numbers}`;
      let made: CatProduct | null = null;
      this.operations.set(id, () => (made ??= create()));
      return {
        productSet: {
          product: null,
          productSetOperation: { id, status: "CREATED", userErrors: [] },
          userErrors: [],
        },
      };
    }
    const product = create();
    if (this.echo && !existing) await this.deliverProduct(shop, product, "PRODUCTS_CREATE");
    if (fault?.kind === "lostResponse")
      throw new SyncError("UNKNOWN_OUTCOME", "The mutation outcome is uncertain.", false, true);
    return {
      productSet: {
        product: {
          ...this.core(product),
          options: product.options.map((option, index) => ({
            id: `o${index}`,
            name: option.name,
            position: index + 1,
            optionValues: option.values.map((name) => ({ id: name, name })),
          })),
          media: {
            nodes: product.media
              .slice(0, Number(variables.mediaFirst ?? 1))
              .map((m) => ({ id: m.id, alt: m.alt, status: m.status, mediaContentType: m.contentType })),
          },
          variants: {
            nodes: product.variants
              .slice(0, Number(variables.variantsFirst ?? 1))
              .map((v) => {
                const node = this.variantNode(v);
                return {
                  id: node.id,
                  sku: node.sku,
                  price: node.price,
                  compareAtPrice: node.compareAtPrice,
                  taxable: node.taxable,
                  inventoryPolicy: node.inventoryPolicy,
                  position: node.position,
                  updatedAt: node.updatedAt,
                  selectedOptions: node.selectedOptions,
                  inventoryItem: {
                    id: v.item,
                    tracked: v.tracked,
                    requiresShipping: v.requiresShipping,
                    measurement: { weight: v.weight },
                  },
                };
              }),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
        productSetOperation: null,
        userErrors: [],
      },
    };
  }

  private createProduct(
    shop: string,
    products: Map<string, CatProduct>,
    input: Record<string, unknown>,
    marker: string | null,
  ) {
    const n = ++numbers;
    const now = this.now();
    const id = `gid://shopify/Product/${n}`;
    const files = (input.files as Record<string, string>[] | undefined) ?? [];
    const media: CatMedia[] = files.map((file, index) => ({
      id: `gid://shopify/MediaImage/${n}${index}`,
      alt: file.alt ?? "",
      status: "PROCESSING",
      url: `https://cdn.shopify.com/s/files/1/copy/files/${file.filename.replace(/(\.[a-z]+)?$/, `_${randomUUID().slice(0, 8)}$1`)}?v=1`,
      width: 800 + index,
      height: 600,
      fileSize: 1000 + index,
      contentType: "IMAGE",
      createdAt: now,
    }));
    const sent = (input.variants as Record<string, unknown>[]) ?? [];
    const variants: CatVariant[] = sent.map((variant, index) => {
      const item = (variant.inventoryItem ?? {}) as Record<string, unknown>;
      const file = variant.file as { filename?: string } | undefined;
      const mediaIndex = file ? files.findIndex((f) => f.filename === file.filename) : -1;
      const weight = (item.measurement as { weight?: { value: number; unit: string } } | undefined)?.weight;
      return {
        id: `gid://shopify/ProductVariant/${n}${index}`,
        sku: (variant.sku as string | undefined) ?? null,
        barcodes: (variant.barcodes as { value: string; type?: string }[] | undefined) ?? [],
        price: String(variant.price),
        compareAtPrice: (variant.compareAtPrice as string | undefined) ?? null,
        taxable: variant.taxable !== false,
        inventoryPolicy: String(variant.inventoryPolicy ?? "DENY"),
        position: Number(variant.position ?? index + 1),
        updatedAt: now,
        options: (variant.optionValues as { optionName: string; name: string }[]).map(
          (o) => [o.optionName, o.name] as [string, string],
        ),
        mediaId: mediaIndex >= 0 ? media[mediaIndex].id : null,
        item: `gid://shopify/InventoryItem/${n}${index}`,
        tracked: item.tracked === true,
        requiresShipping: item.requiresShipping !== false,
        weight: weight ?? null,
        cost: (item.cost as string | undefined) ?? null,
        country: (item.countryCodeOfOrigin as string | undefined) ?? null,
        hs: (item.harmonizedSystemCode as string | undefined) ?? null,
      };
    });
    let handle = typeof input.handle === "string" ? input.handle : String(input.title).toLowerCase().replace(/\W+/g, "-");
    while ([...products.values()].some((p) => p.handle === handle)) handle = `${handle}-1`;
    const seo = (input.seo ?? {}) as { title?: string; description?: string };
    const product: CatProduct = {
      id,
      shop,
      title: String(input.title),
      handle,
      status: String(input.status ?? "ACTIVE"),
      descriptionHtml: String(input.descriptionHtml ?? ""),
      vendor: String(input.vendor ?? ""),
      productType: String(input.productType ?? ""),
      tags: [...((input.tags as string[]) ?? [])],
      seoTitle: seo.title || null,
      seoDescription: seo.description || null,
      categoryId: (input.category as string | undefined) ?? null,
      createdAt: now,
      updatedAt: now,
      giftCard: false,
      combinedListingRole: null,
      requiresComponents: false,
      sellingPlanOnly: false,
      linkedOption: false,
      options: ((input.productOptions as { name: string; values: { name: string }[] }[]) ?? []).map(
        (o) => ({ name: o.name, values: o.values.map((v) => v.name) }),
      ),
      variants,
      media,
      marker,
      publications: new Set(),
    };
    products.set(id, product);
    for (const variant of variants) {
      this.store(shop).items.set(variant.item, { tracked: variant.tracked, product: id });
      if (this.createLevels && variant.tracked)
        for (const location of this.shops.get(shop)!.locations)
          this.stock(shop, variant.item, location.id, 0, { product: id });
    }
    return product;
  }
}

export const fake = new CatalogFake();
