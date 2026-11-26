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
 * Both stores' products with real variants and options, for package 5 (WPAS-v2 section
 * 13): it answers the product reads, the field and tag writes, and the four variant
 * mutations as the 2026-10 documents describe them, keeps each variant's own updatedAt,
 * and hands every stock operation to the two-store stock fake, whose items follow each
 * variant's tracking. Gates are checked as shopifyRequest checks them. Every call is
 * recorded with its shop.
 */

export type FakeVariant = {
  id: string;
  item: string;
  options: { name: string; value: string }[];
  sku: string | null;
  barcodes: { value: string; type: string | null }[];
  price: string;
  compareAtPrice: string | null;
  taxable: boolean;
  inventoryPolicy: string;
  requiresShipping: boolean;
  weight: { value: number; unit: string };
  tracked: boolean;
  updatedAt: number;
};
export type FakeOption = { name: string; values: string[] };
export type FakeProduct = {
  id: string;
  title: string;
  handle: string;
  status: string;
  descriptionHtml: string;
  vendor: string;
  productType: string;
  tags: string[];
  updatedAt: number;
  options: FakeOption[];
  variants: FakeVariant[];
  media: string[];
};
export type Call = {
  shop: string;
  operation: string;
  variables: Record<string, unknown>;
  options: GateRequest;
};
type Fault =
  | { kind: "lostResponse" }
  | { kind: "lostRequest" }
  | { kind: "refuse"; code: string; message?: string };

export const VARIANT_MUTATIONS = new Set([
  "SyncPilotVariantsUpdate",
  "SyncPilotVariantsCreate",
  "SyncPilotVariantsDelete",
  "SyncPilotStructureRewrite",
]);
const STOCK_OPERATIONS = new Set([
  "SyncPilotStockRead",
  "SyncPilotStockApply",
  "SyncPilotStockActivate",
  "SyncPilotStockHistoryLink",
]);

let numbers = 9_000_000;
const next = () => ++numbers;

export class VariantFake {
  stores = new Map<string, Map<string, FakeProduct>>();
  owner = new Map<string, string>();
  calls: Call[] = [];
  stock = new StockFake();
  time = Math.floor(Date.now() / 1000) * 1000;
  faults = new Map<string, Fault[]>();
  echo = true;
  before?: (call: Call) => void | Promise<void>;
  /** Asynchronous rewrites: the product each operation names, once polled this many times. */
  operations = new Map<string, { product: string; polls: number }>();
  /** How many polls an asynchronous rewrite answers as still running. */
  operationPolls = 0;
  private echoes: [string, FakeProduct][] = [];

  reset() {
    this.stores.clear();
    this.owner.clear();
    this.calls = [];
    this.stock.reset();
    this.time = Math.floor(Date.now() / 1000) * 1000;
    this.faults.clear();
    this.echo = true;
    this.before = undefined;
    this.echoes = [];
    this.operations.clear();
    this.operationPolls = 0;
  }
  tick() {
    this.time += 1000;
    return this.time;
  }
  fault(operation: string, fault: Fault) {
    this.faults.set(operation, [...(this.faults.get(operation) ?? []), fault]);
  }

  variant(fields: Partial<FakeVariant> = {}): FakeVariant {
    const n = next();
    return {
      id: `gid://shopify/ProductVariant/${n}`,
      item: `gid://shopify/InventoryItem/${n}`,
      options: [{ name: "Size", value: "M" }],
      sku: `SKU-${n}`,
      barcodes: [],
      price: "10.00",
      compareAtPrice: null,
      taxable: true,
      inventoryPolicy: "DENY",
      requiresShipping: true,
      weight: { value: 100, unit: "GRAMS" },
      tracked: true,
      updatedAt: this.tick(),
      ...fields,
    };
  }

  /**
   * A product with these variants (each `{ size, ...fields }`), one option "Size". The
   * stock fake learns each item, stocked at `location` with `stock` when given.
   */
  product(
    shop: string,
    variants: (Partial<FakeVariant> & { size?: string })[] = [{ size: "M" }],
    fields: Partial<FakeProduct> = {},
    stock?: { location: string; available: number | number[] },
  ) {
    const n = next();
    const list = variants.map(({ size, ...rest }) =>
      this.variant({
        options: [{ name: "Size", value: size ?? "M" }],
        ...rest,
      }),
    );
    const product: FakeProduct = {
      id: `gid://shopify/Product/${n}`,
      title: "Hat",
      handle: `hat-${n}`,
      status: "ACTIVE",
      descriptionHtml: "<p>Warm</p>",
      vendor: "Acme",
      productType: "Hats",
      tags: [],
      updatedAt: this.tick(),
      options: [
        {
          name: "Size",
          values: [
            ...new Set(list.map((variant) => variant.options[0].value)),
          ],
        },
      ],
      variants: list,
      media: [`gid://shopify/MediaImage/${n}`],
      ...fields,
    };
    if (!this.stores.has(shop)) this.stores.set(shop, new Map());
    this.stores.get(shop)!.set(product.id, product);
    this.owner.set(product.id, shop);
    list.forEach((variant, index) => {
      this.owner.set(variant.id, shop);
      this.learnItem(shop, variant, product.id);
      if (stock && variant.tracked) {
        const available = Array.isArray(stock.available)
          ? stock.available[index]
          : stock.available;
        this.stock.stock(shop, variant.item, stock.location, available, {
          product: product.id,
        });
      }
    });
    return product;
  }
  private learnItem(shop: string, variant: FakeVariant, product: string) {
    const store = this.stock.store(shop);
    const known = store.items.get(variant.item);
    store.items.set(variant.item, {
      tracked: variant.tracked,
      product: known?.product ?? product,
    });
  }
  get(shop: string, id: string) {
    return this.stores.get(shop)?.get(id);
  }
  variantOf(shop: string, product: string, size: string) {
    return this.get(shop, product)!.variants.find(
      (variant) => variant.options[0]?.value === size,
    );
  }
  mutations(name?: string) {
    return this.calls.filter((call) =>
      name ? call.operation === name : VARIANT_MUTATIONS.has(call.operation),
    );
  }
  /** Reads and writes that named a GID of another store than the one called. */
  crossed() {
    return this.calls.filter((call) => {
      const ids: unknown[] = [
        call.variables.id,
        call.variables.productId,
        ...((call.variables.ids as unknown[]) ?? []),
        ...((call.variables.variantsIds as unknown[]) ?? []),
      ];
      const identifier = call.variables.identifier as { id?: string } | undefined;
      if (identifier?.id) ids.push(identifier.id);
      for (const variant of (call.variables.variants as { id?: string }[]) ?? [])
        if (variant.id) ids.push(variant.id);
      return ids.some(
        (id) =>
          typeof id === "string" &&
          this.owner.has(id) &&
          this.owner.get(id) !== call.shop,
      );
    });
  }

  // ---- What a person does in the admin ----

  async edit(shop: string, id: string, patch: Partial<FakeProduct>, deliver = true) {
    const product = this.get(shop, id)!;
    Object.assign(product, patch, { updatedAt: this.tick() });
    if (deliver) await this.deliver(shop, product);
  }
  async editVariant(
    shop: string,
    product: string,
    size: string,
    patch: Partial<FakeVariant>,
    deliver = true,
  ) {
    const p = this.get(shop, product)!;
    const variant = this.variantOf(shop, product, size)!;
    Object.assign(variant, patch, { updatedAt: patch.updatedAt ?? this.tick() });
    p.updatedAt = Math.max(this.tick(), variant.updatedAt);
    if (patch.tracked !== undefined) {
      this.learnItem(shop, variant, product);
      // Tracking has its own topic, inventory_items/update.
      if (deliver) this.stock.track(shop, variant.item, patch.tracked);
    }
    if (deliver) await this.deliver(shop, p);
    return variant;
  }
  /** A person adds a variant; a new value joins its option at the end. */
  async addVariant(
    shop: string,
    product: string,
    fields: Partial<FakeVariant> & { size: string },
    deliver = true,
  ) {
    const p = this.get(shop, product)!;
    const { size, ...rest } = fields;
    const variant = this.variant({ options: [{ name: "Size", value: size }], ...rest });
    p.variants.push(variant);
    if (!p.options[0].values.includes(size)) p.options[0].values.push(size);
    p.updatedAt = this.tick();
    this.owner.set(variant.id, shop);
    this.learnItem(shop, variant, product);
    if (deliver) await this.deliver(shop, p);
    return variant;
  }
  /** A person deletes a variant; its value stays, with no variants (hasVariants false). */
  async deleteVariant(shop: string, product: string, size: string, deliver = true) {
    const p = this.get(shop, product)!;
    const variant = this.variantOf(shop, product, size)!;
    p.variants = p.variants.filter((v) => v.id !== variant.id);
    this.stock.store(shop).items.delete(variant.item);
    p.updatedAt = this.tick();
    if (deliver) await this.deliver(shop, p);
    return variant;
  }

  /** A person renames an option value: every variant on it follows, and keeps its id. */
  async renameValue(shop: string, product: string, from: string, to: string) {
    const p = this.get(shop, product)!;
    p.options[0].values = p.options[0].values.map((v) => (v === from ? to : v));
    for (const variant of p.variants)
      if (variant.options[0].value === from) {
        variant.options[0].value = to;
        variant.updatedAt = this.tick();
      }
    p.updatedAt = this.tick();
    await this.deliver(shop, p);
  }
  /** A person reorders an option's values. */
  async reorderValues(shop: string, product: string, values: string[]) {
    const p = this.get(shop, product)!;
    p.options[0].values = values;
    p.updatedAt = this.tick();
    await this.deliver(shop, p);
  }
  /** A person adds an option: every variant takes its first value. */
  async addOption(shop: string, product: string, name: string, value: string) {
    const p = this.get(shop, product)!;
    p.options.push({ name, values: [value] });
    for (const variant of p.variants) variant.options.push({ name, value });
    p.updatedAt = this.tick();
    await this.deliver(shop, p);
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
          product.options,
          product.variants.map((v) => [
            v.price,
            v.compareAtPrice,
            v.sku,
            v.barcodes,
            v.taxable,
            v.inventoryPolicy,
            v.options,
          ]),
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
        stockHash: `stock-${product.variants.length}`,
      },
    });
  }
  /** Stock deliveries that are due, stored as the routes store them. */
  async deliverStock(shops: string[]) {
    const due = this.stock.due().filter((d) => shops.includes(d.shop));
    for (const delivery of due)
      await prisma.webhookEvent.create({
        data: {
          shopDomain: delivery.shop,
          deliveryId: randomUUID(),
          topic: delivery.topic,
          status: "RECEIVED",
          resourceId: delivery.item,
          locationGid: delivery.location ?? null,
          signedUpdatedAt: delivery.updatedAt,
        },
      });
    return due.length;
  }

  // ---- Answers ----

  private options(product: FakeProduct) {
    return product.options.map((option, index) => ({
      id: `gid://shopify/ProductOption/${index + 1}`,
      name: option.name,
      position: index + 1,
      linkedMetafield: null,
      optionValues: option.values.map((name, at) => ({
        id: `gid://shopify/ProductOptionValue/${index + 1}${at}`,
        name,
        hasVariants: product.variants.some(
          (variant) =>
            variant.options.find((o) => o.name === option.name)?.value === name,
        ),
      })),
    }));
  }
  private core(product: FakeProduct) {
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
      seo: { title: null, description: null },
      category: null,
      options: this.options(product),
    };
  }
  variantNode(variant: FakeVariant) {
    return {
      id: variant.id,
      title: variant.options.map((o) => o.value).join(" / "),
      sku: variant.sku,
      barcodes: {
        nodes: variant.barcodes.slice(0, 5),
        pageInfo: { hasNextPage: variant.barcodes.length > 5 },
      },
      price: variant.price,
      compareAtPrice: variant.compareAtPrice,
      taxable: variant.taxable,
      inventoryPolicy: variant.inventoryPolicy,
      position: 1,
      updatedAt: new Date(variant.updatedAt).toISOString(),
      requiresComponents: false,
      selectedOptions: variant.options.map((o) => ({ ...o, optionValue: { id: "x" } })),
      media: { nodes: [] },
      inventoryItem: {
        id: variant.item,
        tracked: variant.tracked,
        requiresShipping: variant.requiresShipping,
        updatedAt: new Date(variant.updatedAt).toISOString(),
        unitCost: { amount: "4.50" },
        countryCodeOfOrigin: null,
        harmonizedSystemCode: null,
        measurement: { weight: { ...variant.weight } },
      },
    };
  }

  async request(
    shop: string,
    document: string,
    variables: Record<string, unknown> = {},
    options: GateRequest & { lane?: string } = {},
  ): Promise<unknown> {
    const operation = /(?:query|mutation)\s+(\w+)/.exec(document)?.[1] ?? "";
    if (STOCK_OPERATIONS.has(operation)) {
      this.stock.store(shop);
      this.calls.push({ shop, operation, variables, options });
      return this.stock.request(shop, document, variables, options);
    }
    const verdict = requiredGates(document, variables, options);
    if ("refused" in verdict)
      throw new SyncError("UNKNOWN_MUTATION", "Not a SyncPilot mutation.");
    if (verdict.write) {
      const closed = closedGate(verdict.gates);
      if (closed) throw new SyncError(GATE_CODES[closed], GATE_MESSAGES[closed]);
    }
    const call = { shop, operation, variables, options };
    this.calls.push(call);
    await this.before?.(call);
    const store = this.stores.get(shop) ?? new Map<string, FakeProduct>();
    const fault = verdict.write ? this.faults.get(operation)?.shift() : undefined;
    if (fault?.kind === "lostRequest")
      throw new SyncError("UNKNOWN_OUTCOME", "Lost request", false, true);
    if (verdict.write) {
      const answer =
        fault?.kind === "refuse"
          ? this.refusal(operation, fault.code, fault.message)
          : this.mutate(shop, store, operation, variables);
      for (const [owner, product] of this.echoes.splice(0))
        await this.deliver(owner, product);
      if (fault?.kind === "lostResponse")
        throw new SyncError("UNKNOWN_OUTCOME", "Lost response", false, true);
      return answer;
    }
    switch (operation) {
      case "SyncPilotVariantsBySku": {
        // Package 4's SKU search, fuzzy as Shopify's is: a SKU containing the asked one.
        const asked = [...String(variables.query).matchAll(/sku:"((?:[^"\\]|\\.)*)"/g)].map((m) =>
          m[1].replace(/\\(.)/g, "$1").toLowerCase(),
        );
        const nodes = [...store.values()].flatMap((product) =>
          product.variants
            .filter((v) => v.sku && asked.some((sku) => v.sku!.toLowerCase().includes(sku)))
            .map((v) => ({
              id: v.id,
              sku: v.sku,
              product: { id: product.id, handle: product.handle },
              inventoryItem: { id: v.item, tracked: v.tracked },
            })),
        );
        return { productVariants: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } };
      }
      case "SyncPilotProductOperation": {
        // Package 4's poll, as an asynchronous rewrite reads it: no status names assumed.
        const running = this.operations.get(String(variables.id));
        if (!running) return { productOperation: null };
        const done = running.polls++ >= this.operationPolls;
        const product = done ? store.get(running.product) : undefined;
        return {
          productOperation: {
            __typename: "ProductSetOperation",
            id: variables.id,
            status: done ? "COMPLETE" : "ACTIVE",
            product: product
              ? { id: product.id, handle: "h", updatedAt: new Date(this.time).toISOString(), descriptionHtml: "" }
              : null,
            userErrors: [],
          },
        };
      }
      case "SyncPilotProductCore": {
        const product = store.get(String(variables.id));
        return {
          shop: { myshopifyDomain: shop },
          product: product ? this.core(product) : null,
        };
      }
      case "SyncPilotProductMedia": {
        const product = store.get(String(variables.id));
        return {
          product: product
            ? {
                id: product.id,
                media: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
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
                  nodes: product.variants.map((v) => this.variantNode(v)),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              }
            : null,
        };
      }
      case "SyncPilotProductExists":
        return {
          shop: { myshopifyDomain: shop },
          nodes: (variables.ids as string[]).map((id) =>
            store.has(id)
              ? { id, title: store.get(id)!.title }
              : this.findVariant(store, id)
                ? { id }
                : null,
          ),
        };
      // The variant link's node read, with the narrow fields that query selects.
      case "SyncPilotResources":
        return {
          nodes: (variables.ids as string[]).map((id) => {
            const found = this.findVariant(store, id);
            if (!found) return null;
            const { variant, product } = found;
            return {
              id: variant.id,
              sku: variant.sku,
              barcodes: { nodes: variant.barcodes.slice(0, 1).map((b) => ({ value: b.value })) },
              price: variant.price,
              compareAtPrice: variant.compareAtPrice,
              taxable: variant.taxable,
              inventoryPolicy: variant.inventoryPolicy,
              selectedOptions: variant.options.map((o) => ({ ...o })),
              product: { id: product.id },
              inventoryItem: { id: variant.item, tracked: variant.tracked },
            };
          }),
        };
      case "SyncPilotProductSweepPage":
        return {
          shop: { myshopifyDomain: shop },
          productsCount: { count: store.size, precision: "EXACT" },
          products: {
            nodes: [...store.values()].map((p) => ({
              id: p.id,
              updatedAt: new Date(p.updatedAt).toISOString(),
            })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      case "SyncPilotChangedProducts":
        return {
          products: {
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
    }
    throw new Error(`The variant fake does not answer ${operation}`);
  }

  private findVariant(store: Map<string, FakeProduct>, id: string) {
    for (const product of store.values()) {
      const variant = product.variants.find((v) => v.id === id);
      if (variant) return { variant, product };
    }
    return null;
  }

  private refusal(operation: string, code: string, message = code) {
    const key = {
      SyncPilotVariantsUpdate: "productVariantsBulkUpdate",
      SyncPilotVariantsCreate: "productVariantsBulkCreate",
      SyncPilotVariantsDelete: "productVariantsBulkDelete",
      SyncPilotStructureRewrite: "productSet",
      SyncPilotProductFields: "productUpdate",
    }[operation]!;
    return {
      [key]: {
        product: null,
        productVariants: null,
        userErrors: [{ code, field: ["variants"], message }],
      },
    };
  }

  private touched(shop: string, product: FakeProduct) {
    product.updatedAt = this.tick();
    if (this.echo) this.echoes.push([shop, product]);
  }

  private mutate(
    shop: string,
    store: Map<string, FakeProduct>,
    operation: string,
    variables: Record<string, unknown>,
  ) {
    const productId = String(
      variables.productId ??
        (variables.identifier as { id?: string } | undefined)?.id ??
        (variables.product as { id?: string } | undefined)?.id ??
        variables.id,
    );
    const product = store.get(productId);
    if (!product) return this.refusal(operation, "PRODUCT_DOES_NOT_EXIST");
    const productNode = () => ({
      id: product.id,
      updatedAt: new Date(product.updatedAt).toISOString(),
    });
    switch (operation) {
      case "SyncPilotProductFields": {
        const input = variables.product as Record<string, unknown>;
        for (const field of ["title", "handle", "status", "descriptionHtml", "vendor", "productType"] as const)
          if (typeof input[field] === "string") product[field] = input[field] as string;
        this.touched(shop, product);
        return {
          productUpdate: {
            product: { ...this.core(product), media: { nodes: [] } },
            userErrors: [],
          },
        };
      }
      case "SyncPilotTagsAdd":
      case "SyncPilotTagsRemove": {
        const tags = new Set(product.tags);
        for (const tag of variables.tags as string[])
          if (operation === "SyncPilotTagsAdd") tags.add(tag);
          else tags.delete(tag);
        product.tags = [...tags];
        this.touched(shop, product);
        const key = operation === "SyncPilotTagsAdd" ? "tagsAdd" : "tagsRemove";
        return {
          [key]: {
            node: { id: product.id, tags: product.tags, updatedAt: productNode().updatedAt },
            userErrors: [],
          },
        };
      }
      case "SyncPilotVariantsUpdate": {
        const inputs = variables.variants as Record<string, unknown>[];
        for (const input of inputs)
          if (!product.variants.some((v) => v.id === input.id))
            return this.refusal(operation, "PRODUCT_VARIANT_DOES_NOT_EXIST");
        const changed: FakeVariant[] = [];
        for (const input of inputs) {
          const variant = product.variants.find((v) => v.id === input.id)!;
          this.applyFields(variant, input);
          variant.updatedAt = this.tick();
          this.learnItem(shop, variant, product.id);
          changed.push(variant);
        }
        this.touched(shop, product);
        return {
          productVariantsBulkUpdate: {
            product: productNode(),
            productVariants: changed.map((v) => this.variantNode(v)),
            userErrors: [],
          },
        };
      }
      case "SyncPilotVariantsCreate": {
        const inputs = variables.variants as Record<string, unknown>[];
        const names = JSON.stringify(product.options.map((o) => o.name));
        const created: FakeVariant[] = [];
        for (const input of inputs) {
          const values = input.optionValues as { optionName: string; name: string }[];
          if (JSON.stringify(values.map((v) => v.optionName)) !== names)
            return this.refusal(operation, "OPTION_VALUES_FOR_NUMBER_OF_UNKNOWN_OPTIONS");
          const key = JSON.stringify(values.map((v) => [v.optionName, v.name]));
          if (
            product.variants.some(
              (v) => JSON.stringify(v.options.map((o) => [o.name, o.value])) === key,
            )
          )
            return this.refusal(operation, "VARIANT_ALREADY_EXISTS");
        }
        for (const input of inputs) {
          const values = input.optionValues as { optionName: string; name: string }[];
          const variant = this.variant({
            options: values.map((v) => ({ name: v.optionName, value: v.name })),
            sku: null,
            tracked: false,
          });
          this.applyFields(variant, input);
          product.variants.push(variant);
          for (const value of values) {
            const option = product.options.find((o) => o.name === value.optionName)!;
            if (!option.values.includes(value.name)) option.values.push(value.name);
          }
          this.owner.set(variant.id, shop);
          this.learnItem(shop, variant, product.id);
          created.push(variant);
        }
        this.touched(shop, product);
        return {
          productVariantsBulkCreate: {
            product: productNode(),
            productVariants: created.map((v) => this.variantNode(v)),
            userErrors: [],
          },
        };
      }
      case "SyncPilotVariantsDelete": {
        const ids = variables.variantsIds as string[];
        if (ids.some((id) => !product.variants.some((v) => v.id === id)))
          return this.refusal(operation, "AT_LEAST_ONE_VARIANT_DOES_NOT_BELONG_TO_THE_PRODUCT");
        if (product.variants.every((v) => ids.includes(v.id)))
          return this.refusal(operation, "CANNOT_DELETE_LAST_VARIANT");
        for (const id of ids) {
          const variant = product.variants.find((v) => v.id === id)!;
          this.stock.store(shop).items.delete(variant.item);
        }
        product.variants = product.variants.filter((v) => !ids.includes(v.id));
        this.touched(shop, product);
        return { productVariantsBulkDelete: { product: productNode(), userErrors: [] } };
      }
      case "SyncPilotStructureRewrite": {
        const input = variables.input as {
          productOptions: { name: string; values: { name: string }[] }[];
          variants: Record<string, unknown>[];
          files?: unknown;
        };
        // T7's reading: files left out, media stays as it was.
        if ("files" in input) throw new Error("A rewrite sent files");
        product.options = input.productOptions.map((o) => ({
          name: o.name,
          values: o.values.map((v) => v.name),
        }));
        const kept: FakeVariant[] = [];
        for (const entry of input.variants) {
          const values = entry.optionValues as { optionName: string; name: string }[];
          const options = values.map((v) => ({ name: v.optionName, value: v.name }));
          if (entry.id) {
            const variant = product.variants.find((v) => v.id === entry.id);
            if (!variant) return this.refusal(operation, "INVALID");
            variant.options = options;
            variant.updatedAt = this.tick();
            kept.push(variant);
          } else {
            const variant = this.variant({ options, sku: null, tracked: false });
            if (typeof entry.sku === "string") variant.sku = entry.sku;
            this.applyFields(variant, entry);
            this.owner.set(variant.id, shop);
            this.learnItem(shop, variant, product.id);
            kept.push(variant);
          }
        }
        for (const variant of product.variants)
          if (!kept.includes(variant)) this.stock.store(shop).items.delete(variant.item);
        product.variants = kept;
        this.touched(shop, product);
        if (variables.synchronous === false) {
          // Asynchronous: the operation is answered when polled (SyncPilotProductOperation).
          const id = `gid://shopify/ProductSetOperation/${next()}`;
          this.operations.set(id, { product: product.id, polls: 0 });
          return {
            productSet: {
              product: null,
              productSetOperation: { id, status: "CREATED", userErrors: [] },
              userErrors: [],
            },
          };
        }
        return {
          productSet: {
            product: {
              ...productNode(),
              options: this.options(product),
              variants: {
                nodes: kept.map((v) => this.variantNode(v)),
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
            productSetOperation: null,
            userErrors: [],
          },
        };
      }
    }
    throw new Error(`The variant fake does not write ${operation}`);
  }

  private applyFields(variant: FakeVariant, input: Record<string, unknown>) {
    if (typeof input.price === "string") variant.price = input.price;
    if (input.compareAtPrice !== undefined)
      variant.compareAtPrice = (input.compareAtPrice as string | null) ?? null;
    if (typeof input.taxable === "boolean") variant.taxable = input.taxable;
    if (typeof input.inventoryPolicy === "string")
      variant.inventoryPolicy = input.inventoryPolicy;
    if (Array.isArray(input.barcodes))
      variant.barcodes = (input.barcodes as { value: string; type?: string }[]).map(
        (b) => ({ value: b.value, type: b.type ?? null }),
      );
    const item = input.inventoryItem as Record<string, unknown> | undefined;
    if (item) {
      if (item.sku !== undefined) variant.sku = (item.sku as string) || null;
      if (typeof item.tracked === "boolean") variant.tracked = item.tracked;
      if (typeof item.requiresShipping === "boolean")
        variant.requiresShipping = item.requiresShipping;
      const weight = (item.measurement as { weight?: { value: number; unit: string } })
        ?.weight;
      if (weight) variant.weight = { ...weight };
    }
  }
}

export const fake = new VariantFake();
