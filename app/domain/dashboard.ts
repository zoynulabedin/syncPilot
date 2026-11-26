/**
 * The dashboard's words and choices (WPAS-v2 section 9), pure: the status line, read
 * from the section 9 table top to bottom, and what each Needs a look row says and
 * offers. The services read the rows; the routes only render what this decides.
 */
import type { GuardKind, Hold, StopKind } from "./guard-limits";
import { pausedByOwner } from "./run-mode";
import type { Side } from "./sides";
import type { Switches } from "./write-gates";

/** A worker whose heartbeat is older than this has stopped (section 9). */
export const WORKER_STALE_MS = 2 * 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The dashboard shows Bangladesh time (`Time` in components/ui), so "today" starts there. */
const DHAKA_OFFSET_MS = 6 * HOUR;

/** Midnight in Asia/Dhaka (no daylight saving) at or before `now`. */
export const dayStart = (now: Date) =>
  new Date(
    Math.floor((now.getTime() + DHAKA_OFFSET_MS) / DAY) * DAY - DHAKA_OFFSET_MS,
  );

export const clockTime = (value: Date | string) =>
  new Date(value).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Dhaka",
  });

export type StatusTone = "success" | "info" | "warning" | "critical";
/** The section 9 table's rows, in order. */
export type StatusRow =
  | "OFF"
  | "WORKER_STOPPED"
  | "WATCHING"
  | "STOPPED"
  | "WRITES_OFF"
  | "WAITING_FOR_STORE"
  | "HOLD_OPEN"
  | "ON"
  | "MANUAL_RUNNING"
  | "MANUAL_ONLY"
  | "PAUSED"
  | "COPYING";

export type StatusInput = {
  status: string;
  pausedFrom: string | null;
  pauseReason: string | null;
  pausedAt: Date | null;
  manualUntil: Date | null;
  stockStop: string | null;
  stockStopSide: string | null;
  needsRebaseline: boolean;
  holds: Record<string, Hold>;
  switches: Switches;
  /** A RUNNING heartbeat newer than two minutes, on the database's clock. */
  workerFresh: boolean;
  /** Stores in BACKOFF or AUTH_LOST, with their last good read. */
  unreachable: { shop: string; lastOkAt: Date | string | null }[];
  /** Both delete directions approved. */
  deletesApproved: boolean;
  /** A pair or key window, a RUNNING first copy on an ON pair, or a job carrying trigger owner. */
  windowOpen: boolean;
  shops: Record<Side, string>;
  /** A first copy that is RUNNING, with its own status line. */
  copy?: { running: boolean; line: string } | null;
};

const KIND_WORDS: Record<GuardKind | StopKind, string> = {
  PRODUCT_DELETES: "product deletes",
  VARIANT_REMOVALS: "variant removals",
  IMAGE_REMOVALS: "image removals",
  NEW_PRODUCTS: "new products",
  CHANGED_FIELDS: "product edits",
  PRICES: "prices",
  SUSPICIOUS_PRICES: "suspicious prices",
  STATUS_AWAY: "status changes",
  AUTO_OVERWRITES: "automatic overwrites",
  WIPED: "everything",
  SHOP_MISMATCH: "everything",
};
export const kindWords = (kind: string) =>
  KIND_WORDS[kind as GuardKind] ?? kind.replaceAll("_", " ").toLowerCase();

/** The held entries of `PairAutomation.holds`, as kind and side. */
export function openHolds(holds: Record<string, Hold>) {
  return Object.entries(holds)
    .filter(([, hold]) => hold.held)
    .map(([key, hold]) => {
      const [kind, side] = key.split(":");
      return { key, kind, side: (side === "B" ? "B" : "A") as Side, hold };
    });
}

const STOPS = new Set(["PRODUCT_DELETES", "WIPED", "SHOP_MISMATCH"]);

/** The words for one open hold, on the status line. */
function holdLine(
  hold: ReturnType<typeof openHolds>[number],
  shops: Record<Side, string>,
) {
  const shop = shops[hold.side];
  const other = shops[hold.side === "A" ? "B" : "A"];
  if (hold.kind === "PRODUCT_DELETES")
    return `${hold.hold.count ?? "Many"} products were deleted in ${shop} within an hour. Nothing was deleted in ${other}`;
  if (hold.kind === "WIPED")
    return `${shop} shows far fewer products than are linked. Nothing from ${shop} is synced`;
  if (hold.kind === "SHOP_MISMATCH")
    return `${shop} answered as another store. Nothing from ${shop} is synced`;
  return `${kindWords(hold.kind)} from ${shop}`;
}

const PAUSE_WORDS: Record<string, string> = {
  OWNER: "Paused by you",
  SCOPE:
    "Paused: a store's app permissions changed. Resume once both stores have approved them",
  UNINSTALL:
    "Paused: SyncPilot was uninstalled in a store, or the stores were disconnected",
  OWNER_ENDED:
    "Paused: the owner who turned sync on is no longer a store owner. Another owner resumes it",
  RESTORE:
    "Paused after a database restore: when you resume, choose which store's stock numbers stand",
};
export const pauseWords = (reason: string | null) =>
  PAUSE_WORDS[reason ?? ""] ?? "Paused";

/**
 * The status line: the first row of the section 9 table that matches. A RUNNING first
 * copy shows its own line in place of a running row.
 */
export function statusLine(input: StatusInput): {
  line: string;
  tone: StatusTone;
  row: StatusRow;
} {
  const { switches, shops } = input;
  const all = switches.SYNC && switches.INVENTORY && switches.AUTOMATIC;
  const running = (line: string, row: StatusRow) =>
    input.copy?.running
      ? {
          line: input.copy.line,
          tone: "info" as const,
          row: "COPYING" as const,
        }
      : { line, tone: "success" as const, row };
  if (input.status === "OFF") return { line: "Off", tone: "info", row: "OFF" };
  if (!input.workerFresh)
    return {
      line: "Not syncing: the worker has stopped",
      tone: "critical",
      row: "WORKER_STOPPED",
    };
  if (input.status === "OBSERVING")
    return { line: "Watching only", tone: "info", row: "WATCHING" };
  const on = input.status === "ON";
  if (on && (input.stockStop || input.needsRebaseline)) {
    const side = input.stockStopSide === "B" ? "B" : "A";
    return {
      line: input.stockStop
        ? `Stopped: many stock edits in ${shops[side]} within 10 minutes. Stock waits for your choice below; products keep syncing`
        : "Stopped: stock waits until you choose which numbers stand",
      tone: "critical",
      row: "STOPPED",
    };
  }
  if (on && (!switches.SYNC || !switches.INVENTORY))
    return {
      line: "Writes are off on the server",
      tone: "warning",
      row: "WRITES_OFF",
    };
  if (on && all && input.unreachable.length) {
    const first = input.unreachable[0];
    return {
      line: `Waiting for ${first.shop}${first.lastOkAt ? `, last read ${clockTime(first.lastOkAt)}` : ", not read yet"}`,
      tone: "warning",
      row: "WAITING_FOR_STORE",
    };
  }
  const holds = openHolds(input.holds);
  if (on && all && holds.length) {
    const stops = holds.filter((hold) => STOPS.has(hold.kind));
    const kinds = holds.filter((hold) => !STOPS.has(hold.kind));
    const parts = [
      ...stops.map((hold) => `Stopped: ${holdLine(hold, shops)}`),
      ...(kinds.length
        ? [
            `On, except ${kinds.map((hold) => holdLine(hold, shops)).join(" and ")}: held, see below`,
          ]
        : []),
    ];
    return {
      line: parts.join(". "),
      tone: stops.length ? "critical" : "warning",
      row: "HOLD_OPEN",
    };
  }
  if (on && all)
    return running(
      `On, syncing both ways${switches.DELETE && input.deletesApproved ? "" : ", deletes off"}`,
      "ON",
    );
  const ownerPaused = pausedByOwner(input);
  if ((on || ownerPaused) && input.windowOpen)
    return running(
      ownerPaused
        ? "Manual sync running, automatic stays paused"
        : "Manual sync running",
      "MANUAL_RUNNING",
    );
  if (on)
    return {
      line: "Manual only: Automatic is off on the server",
      tone: "info",
      row: "MANUAL_ONLY",
    };
  return {
    line: pauseWords(input.pauseReason),
    tone: input.pauseReason === "OWNER" ? "info" : "warning",
    row: "PAUSED",
  };
}

/** "Last manual sync: finished at T, N changed, M failed" or "not finished, K waiting". */
export function lastManualLine(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const manual = value as Record<string, unknown>;
  if (typeof manual.startedAt !== "string") return null;
  if (!manual.closedAt) return "Last manual sync: running";
  if (typeof manual.finishedAt === "string")
    return `Last manual sync: finished at ${clockTime(manual.finishedAt)}, ${Number(manual.changed ?? 0)} changed, ${Number(manual.failed ?? 0)} failed`;
  return `Last manual sync: not finished, ${Number(manual.waiting ?? 0)} waiting`;
}

// ---- Needs a look ----

/** The plain words of section 9's table, by code or state. */
const WORDS: Record<string, string> = {
  STOCK_HELD: "Large change held",
  HELD_LARGE: "Large change held",
  HELD_RUNAWAY: "Large change held: many edits in a short time",
  HELD_BASELINE: "The stores show different numbers for a newly linked item",
  STOCK_STOP: "Stock stopped",
  GUARD_HOLD: "Changes of one kind held",
  STOCK_AMBIGUOUS: "Write unresolved",
  BLOCKED_AMBIGUOUS: "Write unresolved",
  STOCK_STUCK: "Write unresolved: Shopify has not finished it",
  BLOCKED: "Write refused",
  OVERSOLD: "Sold more than in stock",
  SEED_BLOCKED: "Not stocked at the mapped location",
  LEDGER_INCONSISTENT: "Stock record does not add up",
  STOCK_BOTH_INVALID:
    "Both stores came back from unreadable with different numbers; the lower stands",
  SKU_AMBIGUOUS: "Same SKU in several places",
  DUPLICATE_SKU_CROSS: "Same SKU already in the other store",
  HANDLE_TAKEN: "Handle used by another product",
  COPY_MAYBE_DELETED: "The copy may have been deleted",
  MEDIA_PAIRING: "Images did not pair",
  MEDIA_FAILED: "An image failed",
  STRUCTURE_HOLD: "Variants or options differ",
  FIELD_REJECTED: "Value refused",
  ORPHAN_MARKER: "A copy with no link",
  LOOP_SUSPECTED: "Looks like a loop",
  FAILED_LINK: "Copy failed",
  HELD_LINK: "Held",
  EXCLUDED: "Not copied",
  DELETE_HELD_LINK: "Delete waiting for the switch or the approval",
  DELETE_HELD_VARIANT: "Variant removal waiting for the switch or the approval",
};
export const rowWords = (code: string) =>
  WORDS[code] ??
  (code.startsWith("BLOCKED_")
    ? WORDS.BLOCKED
    : code
        .replaceAll("_", " ")
        .toLowerCase()
        .replace(/^./, (c) => c.toUpperCase()));

/** Why a product is not copied, in words; the reasons come from 5.2 and 5.3. */
const EXCLUDED_WORDS: Record<string, string> = {
  TRIAL: "not tagged for the trial; waits for the whole catalog",
  LEFT_ALONE: "left alone by an owner",
  IGNORED: "ignored by an owner at a new-products stop",
  GIFT_CARD: "gift card",
  BUNDLE: "bundle",
  COMBINED_LISTING: "combined listing",
  SELLING_PLAN_ONLY: "sold only with a selling plan",
  OVER_250_VARIANTS: "over 250 variants",
};
export const excludedWords = (reason: string | null) =>
  EXCLUDED_WORDS[reason ?? ""] ??
  (reason ? reason.replaceAll("_", " ").toLowerCase() : "no reason recorded");

/** One owner choice on a row: the route maps `intent` to its service. */
export type RowAction = {
  intent: string;
  label: string;
  fields?: Record<string, string>;
  /** A number the owner types, for Set both. */
  quantity?: number;
  /** An address to follow instead of a form, inside the dashboard. */
  href?: string;
  confirm?: string;
  danger?: boolean;
};

export type GuardChoice = "LET_THROUGH" | "UNDO" | "IGNORE" | "RESTORE";
/** Section 11's choices on a stop, by kind. Leave it stopped is doing nothing. */
export function guardChoices(kind: string): GuardChoice[] {
  if (kind === "NEW_PRODUCTS") return ["LET_THROUGH", "IGNORE"];
  if (kind === "PRODUCT_DELETES") return ["LET_THROUGH", "RESTORE"];
  // Removals are let through, never undone (product-actions.server.ts's REMOVAL_KINDS).
  if (kind === "WIPED" || kind === "SHOP_MISMATCH" || kind === "VARIANT_REMOVALS")
    return ["LET_THROUGH"];
  return ["LET_THROUGH", "UNDO"];
}
/**
 * Choices whose service arrives with a later package; rendered once it is wired. Every
 * choice has its service now: deletes' Let these through and Restore are package 7's.
 */
export const PENDING_GUARD_CHOICES: Partial<Record<string, GuardChoice[]>> = {};

export function guardActions(kind: string, side: Side): RowAction[] {
  const pending = PENDING_GUARD_CHOICES[kind] ?? [];
  const fields = { kind, side };
  const labels: Record<GuardChoice, RowAction> = {
    LET_THROUGH: {
      intent: "guard-let-through",
      label: "Let these through",
      fields,
    },
    UNDO: {
      intent: "guard-undo",
      label: "Undo: the other store wins",
      fields,
      confirm:
        "Undo writes the other store's values back into the store that changed. Continue?",
    },
    IGNORE: {
      intent: "guard-ignore",
      label: "Ignore: do not copy them",
      fields,
    },
    RESTORE: { intent: "guard-restore", label: "Restore", fields },
  };
  return guardChoices(kind)
    .filter((choice) => !pending.includes(choice))
    .map((choice) => labels[choice]);
}

/** Section 11's words for each choice, shown under a stop. */
export const LEAVE_IT_STOPPED =
  "Leave it stopped: do nothing, and the held changes keep waiting.";
