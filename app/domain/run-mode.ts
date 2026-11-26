/**
 * Run mode and writing mode (WPAS-v2 section 9). A stock key or a gated job is claimed
 * only in run mode; a write also needs writing mode. Rows of the section 9 table are
 * checked top to bottom, and the first that matches decides.
 */
import type { JobTrigger } from "./job-operations";
import type { Switches } from "./write-gates";

export type PairStatus = "OFF" | "OBSERVING" | "ON" | "PAUSED";
export type PairAutomationState = {
  status: string;
  pauseReason: string | null;
  pausedFrom: string | null;
  pausedAt: Date | null;
  manualUntil: Date | null;
  stockStop: string | null;
  needsRebaseline: boolean;
};
export type Mode = {
  /** The key or job may be claimed. */
  claim: boolean;
  /** It may also write, under this trigger. */
  writing: false | "automatic" | "owner";
};
const NONE: Mode = { claim: false, writing: false };

/** PAUSED by the owner from ON: owner windows opened after the pause still run. */
export function pausedByOwner(pair: PairAutomationState) {
  return (
    pair.status === "PAUSED" &&
    pair.pauseReason === "OWNER" &&
    pair.pausedFrom === "ON"
  );
}

/** A job carrying trigger owner is its own window; while paused, only one started after the pause. */
function ownerJobWindow(pair: PairAutomationState, trigger: JobTrigger) {
  if (trigger.trigger !== "owner") return false;
  if (pair.status === "ON") return true;
  return (
    pausedByOwner(pair) &&
    !!trigger.ownerAt &&
    !!pair.pausedAt &&
    trigger.ownerAt > pair.pausedAt
  );
}

/**
 * The product lane, for a job that isRunModeGated. `writes` says it ends in a write
 * (one of the new writers), so with SYNC off on an ON pair it is not claimed at all.
 * A pair whose worker heartbeat is stale runs nothing, but the claiming worker is alive
 * by definition, so that row is the dashboard's, not the claim's.
 */
export function jobMode(
  pair: PairAutomationState | null,
  switches: Switches,
  job: { trigger: JobTrigger; writes: boolean },
): Mode {
  if (!pair || pair.status === "OFF") return NONE;
  if (pair.status === "OBSERVING") return { claim: true, writing: false };
  const ownerWindow = ownerJobWindow(pair, job.trigger);
  if (pair.status === "ON" || pausedByOwner(pair)) {
    if (job.writes && !switches.SYNC) return NONE;
    if (pair.status === "ON" && switches.AUTOMATIC)
      return {
        claim: true,
        writing: !switches.SYNC
          ? false
          : job.trigger.trigger === "owner"
            ? "owner"
            : "automatic",
      };
    if (ownerWindow)
      return { claim: true, writing: switches.SYNC ? "owner" : false };
    return NONE;
  }
  return NONE;
}

/**
 * The stock lane, for one key. A window is the pair's manualUntil (Sync now), the key's
 * manualUntil, or a RUNNING first copy on an ON pair (firstCopyWindow).
 */
export function keyMode(
  pair: PairAutomationState | null,
  switches: Switches,
  key: { manualUntil: Date | null },
  now: Date,
  firstCopyWindow = false,
): Mode {
  if (!pair || pair.status === "OFF") return NONE;
  // Before every row: a stop or a pending re-baseline claims and seeds nothing.
  if (pair.stockStop || pair.needsRebaseline) return NONE;
  if (pair.status === "OBSERVING") return { claim: true, writing: false };
  const stockWrites = switches.SYNC && switches.INVENTORY;
  const window =
    (!!pair.manualUntil && pair.manualUntil > now) ||
    (!!key.manualUntil && key.manualUntil > now) ||
    (pair.status === "ON" && firstCopyWindow);
  if (pair.status === "ON") {
    if (!stockWrites) return { claim: true, writing: false };
    if (switches.AUTOMATIC) return { claim: true, writing: "automatic" };
    return window ? { claim: true, writing: "owner" } : NONE;
  }
  if (pausedByOwner(pair) && window)
    return { claim: true, writing: stockWrites ? "owner" : false };
  return NONE;
}
