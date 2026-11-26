import { randomUUID } from "node:crypto";
import prisma from "../../../app/db.server";
import { SyncError } from "../../../app/domain/sync";
import {
  GATE_CODES,
  GATE_MESSAGES,
  closedGate,
  requiredGates,
  type GateRequest,
} from "../../../app/domain/write-gates";
import { fake, type FakeProduct } from "../products/fake-products";

/**
 * The delete half of the two-store fake (WPAS-v2 section 13), around the product fake:
 * `productDelete` with its faults, the twin's levels at every location, its media with
 * image URLs, and its publications, as the 2026-10 documents describe them. Every other
 * operation goes to the product fake. The write gates apply exactly as shopifyRequest
 * applies them, before anything is recorded.
 */
type Fault = "lostRequest" | "lostResponse" | "refused" | "async";

export const deletes = {
  faults: [] as Fault[],
  /** Images per product GID, in position order. */
  images: new Map<string, { url: string; alt: string | null }[]>(),
  /** The app's own deletes produce products/delete deliveries (T2), unless off. */
  echo: true,
  /** An asynchronous delete leaves the product in place until finished by the test. */
  running: new Map<string, string>(),
  /** Full variant nodes per product GID, every field the 2026-10 document asks for. */
  variants: new Map<string, Record<string, unknown>[]>(),
  reset() {
    this.faults = [];
    this.images.clear();
    this.echo = true;
    this.running.clear();
    this.variants.clear();
  },
  /** The productDelete calls that reached a store. */
  sent() {
    return fake.calls.filter(
      (call) => call.operation === "SyncPilotProductDelete",
    );
  },
};

/** A person deletes a product in the admin; Shopify sends products/delete, whose body is only {id}. */
export async function personDeletes(shop: string, id: string, deliver = true) {
  fake.stores.get(shop)!.delete(id);
  if (deliver) await deliverDelete(shop, id);
}
export function deliverDelete(shop: string, id: string) {
  return prisma.webhookEvent.create({
    data: {
      shopDomain: shop,
      deliveryId: randomUUID(),
      topic: "PRODUCTS_DELETE",
      status: "RECEIVED",
      resourceId: id,
    },
  });
}

function productOfItem(shop: string, item: string): FakeProduct | undefined {
  for (const product of fake.stores.get(shop)?.values() ?? [])
    if (product.variants.some((variant) => variant.item === item))
      return product;
  return undefined;
}

export async function request(
  shop: string,
  document: string,
  variables: Record<string, unknown> = {},
  options: GateRequest = {},
): Promise<unknown> {
  const operation = /(?:query|mutation)\s+(\w+)/.exec(document)?.[1] ?? "";
  const own = [
    "SyncPilotProductDelete",
    "SyncPilotItemLevels",
    "SyncPilotProductPublications",
    "SyncPilotProductOperation",
  ];
  const media =
    operation === "SyncPilotProductMedia" &&
    deletes.images.has(String(variables.id));
  const variants =
    operation === "SyncPilotProductVariants" &&
    deletes.variants.has(String(variables.id));
  if (!own.includes(operation) && !media && !variants)
    return fake.request(shop, document, variables, options);
  const verdict = requiredGates(document, variables, options);
  if ("refused" in verdict)
    throw new SyncError("UNKNOWN_MUTATION", "Not a SyncPilot mutation.");
  if (verdict.write) {
    const closed = closedGate(verdict.gates);
    if (closed) throw new SyncError(GATE_CODES[closed], GATE_MESSAGES[closed]);
  }
  const call = { shop, operation, variables, options };
  fake.calls.push(call);
  await fake.before?.(call);
  const store = fake.stores.get(shop) ?? new Map<string, FakeProduct>();
  switch (operation) {
    case "SyncPilotProductDelete": {
      const id = String((variables.input as { id: string }).id);
      const fault = deletes.faults.shift();
      const uncertain = () =>
        new SyncError(
          "UNKNOWN_OUTCOME",
          "The mutation outcome is uncertain.",
          false,
          true,
        );
      if (fault === "lostRequest") throw uncertain();
      if (fault === "refused")
        return {
          productDelete: {
            deletedProductId: null,
            productDeleteOperation: null,
            userErrors: [
              { field: ["id"], message: "Product is part of a bundle" },
            ],
          },
        };
      if (!store.has(id))
        return {
          productDelete: {
            deletedProductId: null,
            productDeleteOperation: null,
            userErrors: [{ field: ["id"], message: "Product does not exist" }],
          },
        };
      if (fault === "async" || variables.synchronous === false) {
        const operationId = `gid://shopify/ProductDeleteOperation/${randomUUID()}`;
        deletes.running.set(id, shop);
        return {
          productDelete: {
            deletedProductId: null,
            productDeleteOperation: {
              id: operationId,
              status: "CREATED",
              deletedProductId: null,
              userErrors: [],
            },
            userErrors: [],
          },
        };
      }
      store.delete(id);
      if (deletes.echo) await deliverDelete(shop, id);
      if (fault === "lostResponse") throw uncertain();
      return {
        productDelete: {
          deletedProductId: id,
          productDeleteOperation: null,
          userErrors: [],
        },
      };
    }
    case "SyncPilotProductOperation":
      return {
        productOperation: {
          __typename: "ProductDeleteOperation",
          status: "ACTIVE",
          product: null,
          id: variables.id,
          deletedProductId: null,
          userErrors: [],
        },
      };
    case "SyncPilotItemLevels": {
      const item = String(variables.id);
      const product = productOfItem(shop, item);
      if (!product) return { inventoryItem: null };
      return {
        inventoryItem: {
          id: item,
          sku: null,
          tracked: true,
          trackedEditable: { locked: false, reason: null },
          inventoryLevels: {
            nodes: [
              {
                id: `gid://shopify/InventoryLevel/${item.split("/").pop()}`,
                isActive: true,
                updatedAt: new Date(fake.time).toISOString(),
                location: { id: "gid://shopify/Location/1", isActive: true },
                quantities: [
                  {
                    name: "available",
                    quantity: product.stock,
                    updatedAt: null,
                  },
                  { name: "on_hand", quantity: product.stock, updatedAt: null },
                  { name: "committed", quantity: 0, updatedAt: null },
                ],
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    }
    case "SyncPilotProductPublications": {
      const product = store.get(String(variables.id));
      return {
        product: product
          ? {
              id: product.id,
              status: product.status,
              resourcePublicationsV2: {
                nodes: [
                  {
                    publication: {
                      id: "gid://shopify/Publication/1",
                      catalog: { title: "Online Store" },
                    },
                    isPublished: true,
                    publishDate: null,
                  },
                ],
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
                nodes: deletes.variants.get(product.id) ?? [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            }
          : null,
      };
    }
    case "SyncPilotProductMedia": {
      const product = store.get(String(variables.id));
      const images = deletes.images.get(String(variables.id)) ?? [];
      return {
        product: product
          ? {
              id: product.id,
              media: {
                nodes: images.map((image, index) => ({
                  id: `gid://shopify/MediaImage/${index + 1}${product.id.split("/").pop()}`,
                  alt: image.alt,
                  mediaContentType: "IMAGE",
                  status: "READY",
                  image: {
                    url: image.url,
                    width: 10,
                    height: 10,
                    altText: image.alt,
                  },
                })),
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            }
          : null,
      };
    }
  }
  throw new Error(`The delete fake does not answer ${operation}`);
}
