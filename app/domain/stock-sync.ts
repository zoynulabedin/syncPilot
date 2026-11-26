/**
 * The stock lane's pure core (WPAS-v2 section 4). Package 1 holds the read
 * classification; the ledger steps join it in later packages.
 */
import { SyncError } from "./sync";

/** What one SyncPilotStockRead node says about one item at one location. */
export type StockRead =
  | { kind: "GONE" }
  | { kind: "UNTRACKED" }
  | { kind: "NOT_STOCKED" }
  | { kind: "LOCATION_INACTIVE" }
  | {
      kind: "VALUE";
      available: number;
      committed: number;
      /** The available quantity's updatedAt, else the level's. */
      updatedAt: Date | null;
    };
export type StockReadKind = StockRead["kind"];

type Quantity = { name?: unknown; quantity?: unknown; updatedAt?: unknown };
type Level = {
  id?: unknown;
  isActive?: unknown;
  updatedAt?: unknown;
  location?: { id?: unknown; isActive?: unknown } | null;
  quantities?: Quantity[] | null;
};
type Node = {
  id?: unknown;
  tracked?: unknown;
  updatedAt?: unknown;
  inventoryLevel?: Level | null;
} | null;

const malformed = () =>
  new SyncError(
    "PARTIAL_GRAPHQL_ERROR",
    "Shopify returned an inventory level this app cannot read.",
    true,
  );
const time = (value: unknown) => {
  if (typeof value !== "string") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

/**
 * Node null: GONE. tracked false: UNTRACKED. Level null or inactive: NOT_STOCKED.
 * Location inactive: LOCATION_INACTIVE. Otherwise the numbers. A non-value is never a
 * zero. A node this cannot read throws, because the read must then change nothing.
 */
export function classifyRead(node: unknown): StockRead {
  if (node === null) return { kind: "GONE" };
  if (!node || typeof node !== "object") throw malformed();
  const item = node as NonNullable<Node>;
  if (typeof item.tracked !== "boolean") throw malformed();
  if (!item.tracked) return { kind: "UNTRACKED" };
  const level = item.inventoryLevel;
  if (level === null || level === undefined) return { kind: "NOT_STOCKED" };
  if (typeof level.isActive !== "boolean") throw malformed();
  if (!level.isActive) return { kind: "NOT_STOCKED" };
  if (typeof level.location?.isActive !== "boolean") throw malformed();
  if (!level.location.isActive) return { kind: "LOCATION_INACTIVE" };
  if (!Array.isArray(level.quantities)) throw malformed();
  const quantity = (name: string) =>
    level.quantities!.find((entry) => entry?.name === name);
  const available = quantity("available"),
    committed = quantity("committed");
  if (
    !available ||
    !committed ||
    !Number.isSafeInteger(available.quantity) ||
    !Number.isSafeInteger(committed.quantity)
  )
    throw malformed();
  return {
    kind: "VALUE",
    available: available.quantity as number,
    committed: committed.quantity as number,
    updatedAt: time(available.updatedAt) ?? time(level.updatedAt),
  };
}

/** At most this many items per SyncPilotStockRead call. */
export const STOCK_READ_BATCH = 100;
