/**
 * What one SyncPilotStockApply answer means (WPAS-v2 section 4.2, RECORD). An answer
 * is a group, a user error code, or a failure before or around the call; each maps to
 * one row of the RECORD table. `mutationErrors` is not reused: its regex turns
 * INVALID_QUANTITY_NEGATIVE into STALE_QUANTITY and the idempotency codes into
 * INVALID_INPUT.
 */
import { CLOSED_GATE_CODES } from "./write-gates";
import { SyncError } from "./sync";

export type ApplyAnswer =
  /** A group came back with no user errors, cached or not. */
  | { kind: "APPLIED"; groupGid: string; groupCreatedAt: Date | null }
  /** CHANGE_FROM_QUANTITY_STALE, or IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED. */
  | { kind: "REFUSED"; code: string }
  /** IDEMPOTENCY_CONCURRENT_REQUEST: Shopify still runs the first request. */
  | { kind: "CONCURRENT"; code: string }
  /** THROTTLED or HTTP 429: the same key after Shopify's wait, no store penalty. */
  | { kind: "THROTTLED"; code: string; retryAfterMs?: number }
  /** SERVICE_UNAVAILABLE: the same key after backoff. */
  | { kind: "UNAVAILABLE"; code: string }
  /** ADJUST_QUANTITIES_FAILED: resent with the same key at 2.5 and 5 minutes. */
  | { kind: "ADJUST_FAILED"; code: string }
  /** No answer that says anything: the same key after backoff, a store failure. */
  | { kind: "TRANSPORT"; code: string }
  /** INVALID_INVENTORY_ITEM, INVALID_LOCATION: the read then classifies the side. */
  | { kind: "INVALID_TARGET"; code: string }
  /** INVALID_QUANTITY_NEGATIVE: kept as a guard only; the pair goes to CLAMP. */
  | { kind: "NEGATIVE"; code: string }
  /** Every other code: the side blocks with Retry. Never a loop. */
  | { kind: "FAILED"; code: string }
  /** 401 or 403: the scope and uninstall path stops the pair. */
  | { kind: "AUTH"; code: string }
  /** A switch closed before any network call: nothing was sent. */
  | { kind: "GATE_CLOSED"; code: string };

const REFUSED = new Set([
  "CHANGE_FROM_QUANTITY_STALE",
  "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED",
]);
const INVALID_TARGET = new Set(["INVALID_INVENTORY_ITEM", "INVALID_LOCATION"]);
/** The codes that mean Shopify could not say; anything unlisted fails the side. */
const TRANSPORT_CODES = new Set([
  "UNKNOWN_OUTCOME",
  "SHOPIFY_5XX",
  "PARTIAL_GRAPHQL_ERROR",
  "NETWORK_TIMEOUT",
  "UNINSTALLED",
  "CONFIGURATION_ERROR",
  "UNKNOWN",
]);

type Payload = {
  inventoryAdjustQuantities?: {
    inventoryAdjustmentGroup?: { id?: unknown; createdAt?: unknown } | null;
    userErrors?: { code?: unknown }[] | null;
  } | null;
};

/** The answer to one sent document, from its data. */
export function classifyApplyData(data: unknown): ApplyAnswer {
  const payload = (data as Payload | null)?.inventoryAdjustQuantities;
  if (!payload) return { kind: "TRANSPORT", code: "NO_PAYLOAD" };
  const errors = Array.isArray(payload.userErrors) ? payload.userErrors : [];
  if (errors.length) {
    const codes = errors.map((error) =>
      typeof error?.code === "string" ? error.code : "UNKNOWN_CODE",
    );
    return classifyCode(codes[0]);
  }
  const group = payload.inventoryAdjustmentGroup;
  if (group && typeof group.id === "string") {
    const created =
      typeof group.createdAt === "string" ? new Date(group.createdAt) : null;
    return {
      kind: "APPLIED",
      groupGid: group.id,
      groupCreatedAt:
        created && !Number.isNaN(created.getTime()) ? created : null,
    };
  }
  // No group and no errors says nothing about whether it landed.
  return { kind: "TRANSPORT", code: "NO_GROUP" };
}

/** One user error code's row of the RECORD table. */
export function classifyCode(code: string): ApplyAnswer {
  if (REFUSED.has(code)) return { kind: "REFUSED", code };
  if (code === "IDEMPOTENCY_CONCURRENT_REQUEST")
    return { kind: "CONCURRENT", code };
  if (code === "THROTTLED") return { kind: "THROTTLED", code };
  if (code === "SERVICE_UNAVAILABLE") return { kind: "UNAVAILABLE", code };
  if (code === "ADJUST_QUANTITIES_FAILED")
    return { kind: "ADJUST_FAILED", code };
  if (INVALID_TARGET.has(code)) return { kind: "INVALID_TARGET", code };
  if (code === "INVALID_QUANTITY_NEGATIVE") return { kind: "NEGATIVE", code };
  return { kind: "FAILED", code };
}

/** The answer when shopifyRequest threw instead of returning data. */
export function classifyApplyError(error: unknown): ApplyAnswer {
  if (!(error instanceof SyncError))
    return { kind: "TRANSPORT", code: "UNKNOWN" };
  if (CLOSED_GATE_CODES.has(error.code))
    return { kind: "GATE_CLOSED", code: error.code };
  if (error.code === "THROTTLED")
    return {
      kind: "THROTTLED",
      code: error.code,
      retryAfterMs: error.retryAfterMs,
    };
  if (error.code === "AUTH_FAILURE") return { kind: "AUTH", code: error.code };
  if (error.code === "UNKNOWN_MUTATION")
    return { kind: "FAILED", code: error.code };
  if (TRANSPORT_CODES.has(error.code))
    return { kind: "TRANSPORT", code: error.code };
  return { kind: "TRANSPORT", code: error.code };
}

/** The status a FAILED code leaves on its side. */
export const blockedStatus = (code: string) => `BLOCKED_${code}`;
