/**
 * The job operations, in one place (WPAS-v2 section 6). Lists that used to name
 * APPLY_PREVIEW by hand read these, so a new write operation cannot be left out of a
 * cancel or a lease recovery by accident.
 */

/** Recovered after a lost lease by retrying from state, or held for a person. */
export type Recovery = "RECOVER_RETRY" | "RECOVER_HOLD";

/** The two-way sync's state-based writers. Each re-checks its link's state itself. */
export const NEW_WRITE_OPERATIONS = [
  "PRODUCT_COPY",
  "PRODUCT_PASS",
  "PRODUCT_PUBLISH",
  "PRODUCT_DELETE",
  "NEW_PRODUCT",
  "FIRST_COPY_FEED",
] as const;
/** The old exact-plan path, kept for pairs whose automation is OFF. */
export const OLD_PLAN_OPERATIONS = ["APPLY_PREVIEW", "AUTO_PREVIEW"] as const;

/**
 * Every operation that may write to a store. A lost lease retries the state-based ones,
 * and holds an approved plan, which cannot be replayed safely. AUTO_PREVIEW is recovered
 * as before: it only builds a plan.
 */
export const WRITE_OPERATIONS: Readonly<Record<string, Recovery>> = {
  ...Object.fromEntries(
    NEW_WRITE_OPERATIONS.map((operation) => [operation, "RECOVER_RETRY"]),
  ),
  APPLY_PREVIEW: "RECOVER_HOLD",
  AUTO_PREVIEW: "RECOVER_RETRY",
};
export const WRITE_OPERATION_NAMES: readonly string[] =
  Object.keys(WRITE_OPERATIONS);

/** Every operation the two-way sync adds, read-only ones included. */
export const NEW_OPERATIONS = [
  ...NEW_WRITE_OPERATIONS,
  "SWITCH_ON_PREVIEW",
  "MEDIA_FOLLOWUP",
  "CATALOG_SWEEP",
] as const;

export const isWriteOperation = (operation: string) =>
  Object.prototype.hasOwnProperty.call(WRITE_OPERATIONS, operation);
export const holdsOnLostLease = (operation: string) =>
  WRITE_OPERATIONS[operation] === "RECOVER_HOLD";
export const isNewOperation = (operation: string) =>
  (NEW_OPERATIONS as readonly string[]).includes(operation);
export const isNewWriteOperation = (operation: string) =>
  (NEW_WRITE_OPERATIONS as readonly string[]).includes(operation);

/**
 * Claimed only in run mode for its trigger (section 9): a job with a link, one of the
 * new writers, or a catalog sweep. SWITCH_ON_PREVIEW is read only and runs while OFF.
 */
export const isRunModeGated = (job: {
  operation: string;
  linkId: string | null;
}) =>
  job.linkId !== null ||
  isNewWriteOperation(job.operation) ||
  job.operation === "CATALOG_SWEEP";

/** 0 live, 1 sweep, 2 first copy. Claim takes the lowest lane first. */
export const LANES = { LIVE: 0, SWEEP: 1, FIRST_COPY: 2 } as const;

/**
 * Idempotency keys carry a round, so an owner action that re-runs a job never reuses a
 * key that already ended: a reused key would be a silent no-op.
 */
export const jobKeys = {
  copy: (linkId: string, copyRound: number) => `copy:${linkId}:${copyRound}`,
  publish: (linkId: string, copyRound: number) =>
    `publish:${linkId}:${copyRound}`,
  delete: (linkId: string, deleteDueAt: Date) =>
    `delete:${linkId}:${deleteDueAt.getTime()}`,
  deleteNow: (linkId: string, auditId: string) =>
    `delete:${linkId}:now:${auditId}`,
  pass: (linkId: string, version: bigint | number) =>
    `pass:${linkId}:${version}`,
  /** A pass or NEW_PRODUCT queued by an owner action. */
  byOwner: (key: string, auditId: string) => `${key}:owner:${auditId}`,
  /** One unknown product on one store, at one version of its dirty row (5.3). */
  newProduct: (shop: string, gid: string, version: bigint | number) =>
    `new:${shop}:${gid}:${version}`,
  feed: (runId: string) => `feed:${runId}`,
  /** A media poll; a Retry starts a new one under its own key. */
  media: (linkId: string, round: number | string) => `media:${linkId}:${round}`,
  preview: (requestId: string) => `switch-on:${requestId}`,
};

export type JobTrigger = { trigger: "owner" | "automatic"; ownerAt?: Date };

/** A job carries trigger owner, and when the owner acted, in its payload. */
export function jobTrigger(payload: unknown): JobTrigger {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return { trigger: "automatic" };
  const { trigger, ownerAt } = payload as Record<string, unknown>;
  if (trigger !== "owner") return { trigger: "automatic" };
  const at = typeof ownerAt === "string" ? new Date(ownerAt) : undefined;
  return {
    trigger: "owner",
    ownerAt: at && !Number.isNaN(at.getTime()) ? at : undefined,
  };
}

/** Would-write retry: 60 s, doubling to the 5-minute cap (section 4.1). */
export function wouldWriteDelay(previousStops: number) {
  return Math.min(300_000, 60_000 * 2 ** Math.max(0, previousStops));
}
