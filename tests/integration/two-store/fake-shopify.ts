import { SyncError } from "../../../app/domain/sync";
import {
  GATE_CODES,
  GATE_MESSAGES,
  closedGate,
  requiredGates,
  type GateRequest,
} from "../../../app/domain/write-gates";

/**
 * The stateful two-store fake (WPAS-v2 section 13): the Shopify side of the
 * simulator's stock world, ported. Each store keeps levels with available, committed,
 * timestamps and history; idempotency records that expire after 24 hours; the
 * compare-and-swap; products with update times; and the deliveries a change causes.
 * Faults are switched per call: lost requests and responses, late landing, stalled
 * requests, read lag, outages, throttling. Assumptions are switched per world: no
 * echo, a replay that answers STALE, negatives refused. Gates are checked as
 * shopifyRequest checks them, before anything reaches the store.
 */

export type Level = {
  available: number;
  committed: number;
  active: boolean;
  updatedAt: Date;
  history: { at: number; available: number; committed: number }[];
};
type Item = { tracked: boolean; product: string | null };
type Product = { updatedAt: Date };
type IdempotencyRecord = {
  fingerprint: string;
  at: number;
  /** The answer, once the request has finished. */
  answer?: unknown;
  /** A stalled request: it lands at this time, and answers CONCURRENT until then. */
  landsAt?: number;
  run?: () => unknown;
};
export type Delivery = {
  at: number;
  shop: string;
  topic: "INVENTORY_LEVELS_UPDATE" | "INVENTORY_ITEMS_UPDATE";
  item: string;
  location?: string;
  updatedAt: Date;
  /** What the body said; the app discards it. Kept for the "delivered numbers" sabotage. */
  available?: number;
};
type Store = {
  shop: string;
  levels: Map<string, Level>;
  items: Map<string, Item>;
  locations: Map<string, { active: boolean }>;
  products: Map<string, Product>;
  idempotency: Map<string, IdempotencyRecord>;
  /** Down: every call throws before reaching the store. */
  down: boolean;
  /** Reads show the level as it was this long ago. */
  readLagMs: number;
  /** Latest delivered number per level, for the sabotage only. */
  delivered: Map<string, number>;
};
export type ApplyFault =
  | "LOSE_REQUEST"
  | "LOSE_RESPONSE"
  | "STALL"
  | "THROTTLE"
  | "ADJUST_FAILED"
  | "SERVICE_UNAVAILABLE";
export type Call = {
  shop: string;
  operation: string;
  variables: Record<string, unknown>;
  at: number;
  outcome?: string;
};

const DAY = 24 * 3_600_000;
const levelKey = (item: string, location: string) => `${item}|${location}`;
const operationOf = (document: string) =>
  /\b(?:query|mutation)\s+([_A-Za-z][_0-9A-Za-z]*)/.exec(document)?.[1] ?? "";

export class FakeShopify {
  stores = new Map<string, Store>();
  calls: Call[] = [];
  deliveries: Delivery[] = [];
  /** Applied idempotency keys and how often each applied (i5). */
  applied = new Map<string, number>();
  /** Below-zero writes and whether real sales took the true number there (i4). */
  belowZero: { shop: string; item: string; to: number }[] = [];
  assumptions = {
    noEcho: false,
    replayStale: false,
    refuseNegative: false,
    /** Sabotage: reads answer the last delivered number, as if deliveries were data. */
    deliveredAsData: false,
  };
  /** Faults for the next StockApply calls, consumed in order, per shop or any shop. */
  applyFaults: { shop?: string; fault: ApplyFault; stallMs?: number }[] = [];
  /** A level that answers every apply with ADJUST_QUANTITIES_FAILED. */
  failingLevels = new Set<string>();
  deliveryDelayMs = 300;
  /** Called after every applied write, as a second sync tool would see it. */
  onApplied:
    | ((shop: string, item: string, location: string, delta: number) => void)
    | null = null;
  private groups = 0;
  private base = Date.now();
  private baseReal = Date.now();

  /** The fake's clock follows the database's simulated one. */
  syncClock(databaseTime: Date) {
    this.base = databaseTime.getTime();
    this.baseReal = Date.now();
  }
  now() {
    return this.base + (Date.now() - this.baseReal);
  }
  reset() {
    this.stores.clear();
    this.calls = [];
    this.deliveries = [];
    this.applied.clear();
    this.belowZero = [];
    this.applyFaults = [];
    this.failingLevels.clear();
    this.assumptions = {
      noEcho: false,
      replayStale: false,
      refuseNegative: false,
      deliveredAsData: false,
    };
    this.deliveryDelayMs = 300;
    this.onApplied = null;
  }

  store(shop: string) {
    let store = this.stores.get(shop);
    if (!store) {
      store = {
        shop,
        levels: new Map(),
        items: new Map(),
        locations: new Map(),
        products: new Map(),
        idempotency: new Map(),
        down: false,
        readLagMs: 0,
        delivered: new Map(),
      };
      this.stores.set(shop, store);
    }
    return store;
  }

  /** A tracked item stocked at a location, in one store. */
  stock(
    shop: string,
    item: string,
    location: string,
    available: number,
    options: { product?: string; committed?: number; active?: boolean } = {},
  ) {
    const store = this.store(shop);
    store.items.set(item, {
      tracked: true,
      product: options.product ?? null,
    });
    store.locations.set(location, { active: true });
    if (options.product)
      store.products.set(options.product, { updatedAt: new Date(this.now()) });
    if (options.active === false) return;
    const now = this.now();
    store.levels.set(levelKey(item, location), {
      available,
      committed: options.committed ?? 0,
      active: true,
      updatedAt: new Date(now),
      history: [{ at: now, available, committed: options.committed ?? 0 }],
    });
  }

  level(shop: string, item: string, location: string) {
    return this.store(shop).levels.get(levelKey(item, location));
  }

  private touch(store: Store, item: string, location: string, level: Level) {
    const now = this.now();
    level.updatedAt = new Date(now);
    level.history.push({
      at: now,
      available: level.available,
      committed: level.committed,
    });
    const product = store.items.get(item)?.product;
    if (product) store.products.set(product, { updatedAt: new Date(now) });
  }

  /** Schedules the delivery a change causes, as Shopify would send it. */
  deliver(
    shop: string,
    item: string,
    location: string,
    options: { delayMs?: number; lose?: boolean; duplicate?: boolean } = {},
  ) {
    if (options.lose) return;
    const level = this.level(shop, item, location);
    const delivery: Delivery = {
      at: this.now() + (options.delayMs ?? this.deliveryDelayMs),
      shop,
      topic: "INVENTORY_LEVELS_UPDATE",
      item,
      location,
      updatedAt: new Date(level?.updatedAt ?? this.now()),
      available: level?.available,
    };
    this.deliveries.push(delivery);
    if (options.duplicate)
      this.deliveries.push({ ...delivery, at: delivery.at + 1500 });
  }

  /** A sale: available moves to committed, and the store sends its delivery. */
  sell(
    shop: string,
    item: string,
    location: string,
    units: number,
    delivery: Parameters<FakeShopify["deliver"]>[3] = {},
  ) {
    const store = this.store(shop);
    const level = store.levels.get(levelKey(item, location))!;
    level.available -= units;
    level.committed += units;
    this.touch(store, item, location, level);
    this.deliver(shop, item, location, delivery);
  }
  /** A person types a number into the admin: an absolute set of available. */
  type(
    shop: string,
    item: string,
    location: string,
    available: number,
    delivery: Parameters<FakeShopify["deliver"]>[3] = {},
  ) {
    const store = this.store(shop);
    const level = store.levels.get(levelKey(item, location))!;
    level.available = available;
    this.touch(store, item, location, level);
    this.deliver(shop, item, location, delivery);
  }
  /** Tracking off or on: the stored number stays (T16). */
  track(shop: string, item: string, tracked: boolean, location?: string) {
    const store = this.store(shop);
    store.items.get(item)!.tracked = tracked;
    this.deliveries.push({
      at: this.now() + this.deliveryDelayMs,
      shop,
      topic: "INVENTORY_ITEMS_UPDATE",
      item,
      updatedAt: new Date(this.now()),
    });
    if (location) {
      const level = store.levels.get(levelKey(item, location));
      if (level) this.touch(store, item, location, level);
    }
  }
  /** Deliveries that are due, taken off the queue in arrival order. */
  due(now = this.now()) {
    const ready = this.deliveries
      .filter((delivery) => delivery.at <= now)
      .sort((a, b) => a.at - b.at);
    this.deliveries = this.deliveries.filter((delivery) => delivery.at > now);
    for (const delivery of ready)
      if (delivery.location && delivery.available !== undefined)
        this.store(delivery.shop).delivered.set(
          levelKey(delivery.item, delivery.location),
          delivery.available,
        );
    return ready;
  }
  nextDelivery() {
    return this.deliveries.reduce<number | null>(
      (next, delivery) =>
        next === null || delivery.at < next ? delivery.at : next,
      null,
    );
  }

  applies(shop?: string) {
    return this.calls.filter(
      (call) =>
        call.operation === "SyncPilotStockApply" &&
        call.outcome === "APPLIED" &&
        (!shop || call.shop === shop),
    );
  }

  /** shopifyRequest, as the app calls it. */
  async request(
    shopDomain: string,
    document: string,
    variables: Record<string, unknown> = {},
    options: GateRequest & { lane?: string } = {},
  ): Promise<unknown> {
    const verdict = requiredGates(document, variables, options);
    if ("refused" in verdict)
      throw new SyncError(
        "UNKNOWN_MUTATION",
        "This mutation is not one SyncPilot may send.",
      );
    if (verdict.write) {
      const closed = closedGate(verdict.gates);
      if (closed)
        throw new SyncError(GATE_CODES[closed], GATE_MESSAGES[closed]);
    }
    const operation = operationOf(document);
    const call: Call = {
      shop: shopDomain,
      operation,
      variables,
      at: this.now(),
    };
    this.calls.push(call);
    const store = this.stores.get(shopDomain);
    if (!store)
      throw new SyncError("UNINSTALLED", "The shop installation is inactive.");
    if (store.down) {
      call.outcome = "DOWN";
      throw new SyncError(
        verdict.write ? "UNKNOWN_OUTCOME" : "NETWORK_TIMEOUT",
        "Shopify did not respond.",
        !verdict.write,
        verdict.write,
      );
    }
    switch (operation) {
      case "SyncPilotStockRead":
        return this.read(store, variables);
      case "SyncPilotStockApply":
        return this.apply(store, variables, call);
      case "SyncPilotStockActivate":
        return this.activate(store, variables);
      case "SyncPilotStockHistoryLink":
        return {
          inventoryItem: {
            id: variables.id,
            sku: null,
            tracked: store.items.get(String(variables.id))?.tracked ?? false,
            inventoryHistoryUrl: `https://${shopDomain}/admin/products/inventory/${String(variables.id).split("/").pop()}/inventory_history`,
            duplicateSkuCount: 0,
          },
        };
      case "SyncPilotChangedProducts":
        return this.changed(store, variables);
      // The full product sweep Sync now queues (package 3): the store's products, one page.
      case "SyncPilotProductSweepPage":
        return {
          shop: { myshopifyDomain: shopDomain },
          productsCount: { count: store.products.size, precision: "EXACT" },
          products: {
            nodes: [...store.products.entries()].map(([id, product]) => ({
              id,
              updatedAt: product.updatedAt.toISOString(),
            })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        };
      default:
        throw new SyncError(
          "PARTIAL_GRAPHQL_ERROR",
          `The fake does not answer ${operation}.`,
        );
    }
  }

  private read(store: Store, variables: Record<string, unknown>) {
    const location = String(variables.locationId);
    const at = this.now() - store.readLagMs;
    return {
      nodes: (variables.itemIds as string[]).map((id) => {
        const item = store.items.get(id);
        if (!item) return null;
        const level = store.levels.get(levelKey(id, location));
        let shown = level
          ? ([...level.history].reverse().find((entry) => entry.at <= at) ??
            level.history[0])
          : undefined;
        if (this.assumptions.deliveredAsData && level) {
          const delivered = store.delivered.get(levelKey(id, location));
          if (delivered !== undefined)
            shown = { ...shown!, available: delivered };
        }
        return {
          id,
          tracked: item.tracked,
          updatedAt: new Date(at).toISOString(),
          inventoryLevel: level
            ? {
                id: `gid://shopify/InventoryLevel/1?inventory_item_id=${id}`,
                isActive: level.active,
                updatedAt: new Date(shown!.at).toISOString(),
                location: {
                  id: location,
                  isActive: store.locations.get(location)?.active ?? true,
                },
                quantities: [
                  {
                    name: "available",
                    quantity: shown!.available,
                    updatedAt: new Date(shown!.at).toISOString(),
                  },
                  {
                    name: "committed",
                    quantity: shown!.committed,
                    updatedAt: null,
                  },
                ],
              }
            : null,
        };
      }),
    };
  }

  private payload(group: unknown, errors: { code: string }[] = []) {
    return {
      inventoryAdjustQuantities: {
        inventoryAdjustmentGroup: group,
        userErrors: errors.map((error) => ({
          ...error,
          field: null,
          message: error.code,
        })),
      },
    };
  }

  /** inventoryAdjustQuantities with its idempotency record and compare-and-swap. */
  private apply(store: Store, variables: Record<string, unknown>, call: Call) {
    const key = String(variables.idempotencyKey);
    const input = variables.input as {
      changes: {
        delta: number;
        changeFromQuantity: number;
        inventoryItemId: string;
        locationId: string;
      }[];
    };
    const fingerprint = JSON.stringify(input);
    const now = this.now();
    const index = this.applyFaults.findIndex(
      (fault) => !fault.shop || fault.shop === store.shop,
    );
    const fault = index >= 0 ? this.applyFaults.splice(index, 1)[0] : null;
    const change = input.changes[0];
    const id = levelKey(change.inventoryItemId, change.locationId);
    if (fault?.fault === "THROTTLE") {
      call.outcome = "THROTTLED";
      const error = new SyncError("THROTTLED", "Throttled", true);
      error.retryAfterMs = 1000;
      throw error;
    }
    if (fault?.fault === "LOSE_REQUEST") {
      call.outcome = "LOST_REQUEST";
      throw new SyncError("UNKNOWN_OUTCOME", "Lost request", false, true);
    }
    if (fault?.fault === "SERVICE_UNAVAILABLE") {
      call.outcome = "UNAVAILABLE";
      return this.payload(null, [{ code: "SERVICE_UNAVAILABLE" }]);
    }
    const record = store.idempotency.get(key);
    if (record && now - record.at < DAY) {
      if (record.fingerprint !== fingerprint) {
        call.outcome = "MISMATCH";
        return this.payload(null, [
          { code: "IDEMPOTENCY_KEY_PARAMETER_MISMATCH" },
        ]);
      }
      if (record.landsAt !== undefined && record.answer === undefined) {
        if (now < record.landsAt) {
          call.outcome = "CONCURRENT";
          return this.payload(null, [
            { code: "IDEMPOTENCY_CONCURRENT_REQUEST" },
          ]);
        }
        record.answer = record.run!();
      }
      if (record.answer !== undefined) {
        const answer = record.answer as ReturnType<FakeShopify["payload"]>;
        const group = answer.inventoryAdjustQuantities.inventoryAdjustmentGroup;
        call.outcome = group ? "CACHED" : "CACHED_ERROR";
        if (group && this.assumptions.replayStale)
          return this.payload(null, [{ code: "CHANGE_FROM_QUANTITY_STALE" }]);
        if (fault?.fault === "LOSE_RESPONSE")
          throw new SyncError("UNKNOWN_OUTCOME", "Lost response", false, true);
        return answer;
      }
    }
    const run = () => {
      const item = store.items.get(change.inventoryItemId);
      if (!item)
        return this.payload(null, [{ code: "INVALID_INVENTORY_ITEM" }]);
      const level = store.levels.get(id);
      if (!level || !level.active)
        return this.payload(null, [{ code: "INVALID_LOCATION" }]);
      if (level.available !== change.changeFromQuantity)
        return this.payload(null, [{ code: "CHANGE_FROM_QUANTITY_STALE" }]);
      const to = level.available + change.delta;
      if (to < 0 && this.assumptions.refuseNegative)
        return this.payload(null, [{ code: "INVALID_QUANTITY_NEGATIVE" }]);
      level.available = to;
      this.touch(store, change.inventoryItemId, change.locationId, level);
      this.applied.set(key, (this.applied.get(key) ?? 0) + 1);
      if (to < 0)
        this.belowZero.push({
          shop: store.shop,
          item: change.inventoryItemId,
          to,
        });
      if (!this.assumptions.noEcho)
        this.deliver(store.shop, change.inventoryItemId, change.locationId);
      this.onApplied?.(
        store.shop,
        change.inventoryItemId,
        change.locationId,
        change.delta,
      );
      return this.payload({
        id: `gid://shopify/InventoryAdjustmentGroup/${++this.groups}`,
        createdAt: level.updatedAt.toISOString(),
        reason: "correction",
        referenceDocumentUri: null,
        changes: [
          { name: "available", delta: change.delta, quantityAfterChange: null },
        ],
      });
    };
    if (fault?.fault === "STALL") {
      store.idempotency.set(key, {
        fingerprint,
        at: now,
        landsAt: now + (fault.stallMs ?? 60_000),
        run,
      });
      call.outcome = "STALLED";
      throw new SyncError("UNKNOWN_OUTCOME", "Timed out", false, true);
    }
    if (fault?.fault === "ADJUST_FAILED" || this.failingLevels.has(id)) {
      call.outcome = "ADJUST_FAILED";
      return this.payload(null, [{ code: "ADJUST_QUANTITIES_FAILED" }]);
    }
    const answer = run();
    const group = answer.inventoryAdjustQuantities.inventoryAdjustmentGroup;
    store.idempotency.set(key, { fingerprint, at: now, answer });
    call.outcome = group
      ? "APPLIED"
      : answer.inventoryAdjustQuantities.userErrors[0]?.code;
    if (fault?.fault === "LOSE_RESPONSE")
      throw new SyncError("UNKNOWN_OUTCOME", "Lost response", false, true);
    return answer;
  }

  /** A stalled request lands at its time even if nobody asks again (late landing). */
  landStalled() {
    const now = this.now();
    for (const store of this.stores.values())
      for (const record of store.idempotency.values())
        if (
          record.landsAt !== undefined &&
          record.answer === undefined &&
          now >= record.landsAt
        )
          record.answer = record.run!();
  }

  private activate(store: Store, variables: Record<string, unknown>) {
    const item = String(variables.inventoryItemId),
      location = String(variables.locationId);
    const id = levelKey(item, location);
    const now = this.now();
    const level = store.levels.get(id) ?? {
      available: 0,
      committed: 0,
      active: true,
      updatedAt: new Date(now),
      history: [{ at: now, available: 0, committed: 0 }],
    };
    level.active = true;
    store.levels.set(id, level);
    store.locations.set(location, { active: true });
    return {
      inventoryActivate: {
        inventoryLevel: {
          id: `gid://shopify/InventoryLevel/1?inventory_item_id=${item}`,
          isActive: true,
          updatedAt: level.updatedAt.toISOString(),
          quantities: [{ name: "available", quantity: level.available }],
        },
        userErrors: [],
      },
    };
  }

  private changed(store: Store, variables: Record<string, unknown>) {
    const since = /updated_at:>'([^']+)'/.exec(String(variables.query))?.[1];
    const after = since ? new Date(since).getTime() : 0;
    const nodes = [...store.products.entries()]
      .filter(([, product]) => product.updatedAt.getTime() > after)
      .sort(([, a], [, b]) => a.updatedAt.getTime() - b.updatedAt.getTime())
      .map(([id, product]) => ({
        id,
        handle: id.split("/").pop(),
        status: "ACTIVE",
        updatedAt: product.updatedAt.toISOString(),
      }));
    return {
      products: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
    };
  }
}

export const fake = new FakeShopify();

/** The vi.mock factory body for shopify-client.server. */
export const shopifyClientMock = {
  shopifyRequest: (
    shop: string,
    document: string,
    variables?: Record<string, unknown>,
    options?: GateRequest,
  ) => fake.request(shop, document, variables, options),
  budgetBelowHalf: () => false,
};
