/**
 * The product guard's limits (WPAS-v2 section 11), pure. Counts live in 5-minute
 * buckets; a write sums the rolling window and reserves units, and over the limit the
 * kind holds for that side until the owner decides. The defaults are judgment calls
 * with no client data behind them, stored in PairAutomation.limits and changeable there.
 */
import type { Side } from "./sides";

export const GUARD_BUCKET_MS = 5 * 60_000;
const MINUTE = 60_000;

export type GuardKind =
  | "PRODUCT_DELETES"
  | "VARIANT_REMOVALS"
  | "IMAGE_REMOVALS"
  | "NEW_PRODUCTS"
  | "CHANGED_FIELDS"
  | "PRICES"
  | "SUSPICIOUS_PRICES"
  | "STATUS_AWAY"
  | "AUTO_OVERWRITES";
/** Holds that stop everything from a side, rather than one kind. */
export type StopKind = "WIPED" | "SHOP_MISMATCH";

export type GuardCounts = {
  /** Active links of the pair (n). */
  links: number;
  variants?: number;
  images?: number;
};
export type GuardWindow = { limit: number; windowMs: number };

const pct = (share: number, of: number) => Math.floor((share * of) / 100);

/** Each kind's windows, from section 11's table; deletes have two. */
export function guardWindows(
  kind: GuardKind,
  counts: GuardCounts,
): GuardWindow[] {
  const n = counts.links;
  switch (kind) {
    case "PRODUCT_DELETES":
      return [
        { limit: Math.max(5, pct(2, n)), windowMs: 60 * MINUTE },
        { limit: Math.max(15, pct(5, n)), windowMs: 24 * 60 * MINUTE },
      ];
    case "VARIANT_REMOVALS":
      return [
        {
          limit: Math.max(25, pct(5, counts.variants ?? 0)),
          windowMs: 60 * MINUTE,
        },
      ];
    case "IMAGE_REMOVALS":
      return [
        {
          limit: Math.max(50, pct(5, counts.images ?? 0)),
          windowMs: 60 * MINUTE,
        },
      ];
    case "NEW_PRODUCTS":
      return [{ limit: Math.max(50, pct(10, n)), windowMs: 60 * MINUTE }];
    case "CHANGED_FIELDS":
      return [{ limit: Math.max(100, pct(20, n)), windowMs: 15 * MINUTE }];
    case "PRICES":
      return [
        {
          limit: Math.max(100, pct(20, counts.variants ?? 0)),
          windowMs: 15 * MINUTE,
        },
      ];
    case "SUSPICIOUS_PRICES":
      return [{ limit: Math.max(10, pct(5, n)), windowMs: 60 * MINUTE }];
    case "STATUS_AWAY":
      return [{ limit: Math.max(10, pct(5, n)), windowMs: 60 * MINUTE }];
    case "AUTO_OVERWRITES":
      return [{ limit: Math.max(20, pct(2, n)), windowMs: 60 * MINUTE }];
  }
}

/**
 * The windows the pair uses: the defaults, with any limit the owner stored in
 * `PairAutomation.limits.guard[kind]` (a number, for the first window) taking its place.
 */
export function pairWindows(
  kind: GuardKind,
  counts: GuardCounts,
  limits: unknown,
): GuardWindow[] {
  const windows = guardWindows(kind, counts);
  const guard =
    limits && typeof limits === "object" && !Array.isArray(limits)
      ? (limits as Record<string, unknown>).guard
      : undefined;
  const stored =
    guard && typeof guard === "object" && !Array.isArray(guard)
      ? (guard as Record<string, unknown>)[kind]
      : undefined;
  if (typeof stored === "number" && Number.isFinite(stored) && stored >= 0)
    windows[0] = { ...windows[0], limit: Math.floor(stored) };
  return windows;
}

export const bucketStart = (now: Date) =>
  new Date(Math.floor(now.getTime() / GUARD_BUCKET_MS) * GUARD_BUCKET_MS);

/** Let these through: one allowance, the count shown plus 10%, valid 60 minutes. */
export const ALLOWANCE_MS = 60 * MINUTE;
export const allowanceFor = (shown: number) => Math.ceil(shown * 1.1);

export type Hold = {
  held: boolean;
  since?: string;
  count?: number;
  limit?: number;
  allowance?: number;
  allowanceUntil?: string;
  /** The links whose writes of this kind the hold refused, for Let these through and Undo. */
  links?: string[];
};
export const holdKey = (kind: GuardKind | StopKind, side: Side) =>
  `${kind}:${side}`;

/** Reads PairAutomation.holds, dropping anything that is not a hold. */
export function readHolds(value: unknown): Record<string, Hold> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const holds: Record<string, Hold> = {};
  for (const [key, hold] of Object.entries(value))
    if (hold && typeof hold === "object" && !Array.isArray(hold))
      holds[key] = { ...(hold as Hold), held: !!(hold as Hold).held };
  return holds;
}

/** The limit an allowance raises a window to while it is valid. */
export function effectiveLimit(limit: number, hold: Hold | undefined, now: Date) {
  if (
    hold?.allowance &&
    hold.allowanceUntil &&
    Date.parse(hold.allowanceUntil) > now.getTime()
  )
    return Math.max(limit, hold.allowance);
  return limit;
}

/**
 * Wiped store (section 11): an EXACT products count more than max(10, 10% n) below the
 * active links stops everything from that side. AT_LEAST, or any other precision, never
 * trips it.
 */
export function wipedStore(
  count: { count: number; precision: string } | null | undefined,
  activeLinks: number,
) {
  if (!count || count.precision !== "EXACT") return false;
  return count.count < activeLinks - Math.max(10, pct(10, activeLinks));
}
