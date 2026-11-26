/**
 * The four deployment switches, and which of them each document sent to Shopify needs
 * (WPAS-v2 section 10). shopifyRequest asks this before any network call: the gates
 * come from the document itself, so a writer that forgets to say it writes is still
 * stopped, and a caller's options can add a gate but never remove one.
 */

export type Gate = "SYNC" | "INVENTORY" | "AUTOMATIC" | "DELETE";
export type WriteTrigger = "automatic" | "owner";
export type Switches = Readonly<Record<Gate, boolean>>;
type Environment = Record<string, string | undefined>;

/** Each switch counts only when it is exactly "true". */
export function writeGates(env: Environment = process.env): Switches {
  return {
    SYNC: env.SYNC_WRITE_ENABLED === "true",
    INVENTORY: env.INVENTORY_WRITE_ENABLED === "true",
    AUTOMATIC: env.AUTOMATIC_SYNC_ENABLED === "true",
    DELETE: env.PRODUCT_DELETE_ENABLED === "true",
  };
}

/** True when any variable carries `inventoryItem.tracked`, at any depth, whatever its value. */
export function carriesTracking(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(carriesTracking);
  if (!value || typeof value !== "object") return false;
  for (const [key, inner] of Object.entries(value)) {
    if (
      key === "inventoryItem" &&
      inner &&
      typeof inner === "object" &&
      !Array.isArray(inner) &&
      Object.prototype.hasOwnProperty.call(inner, "tracked")
    )
      return true;
    if (carriesTracking(inner)) return true;
  }
  return false;
}

type Rule = (variables: Record<string, unknown>) => readonly Gate[];
const always =
  (...gates: Gate[]): Rule =>
  () =>
    gates;
const withTracking =
  (...gates: Gate[]): Rule =>
  (variables) =>
    carriesTracking(variables) ? [...gates, "INVENTORY"] : gates;

/**
 * Every mutation this app may send, by operation name, with the gates it needs besides
 * AUTOMATIC, which every write run under trigger automatic needs. A mutation that is
 * not listed here is refused. The Appendix A literals only show input shapes and are
 * never sent, so they have no entry.
 */
export const WRITE_GATES: Readonly<Record<string, Rule>> = {
  // Stock lane.
  SyncPilotStockApply: always("SYNC", "INVENTORY"),
  SyncPilotStockActivate: always("SYNC", "INVENTORY"),
  // Creates and the structure rewrite. The rewrite removes any variant its list omits.
  SyncPilotProductSet: always("SYNC"),
  SyncPilotStructureRewrite: withTracking("SYNC", "DELETE"),
  // Fields, tags, variants, media and image order.
  SyncPilotProductFields: always("SYNC"),
  SyncPilotTagsAdd: always("SYNC"),
  SyncPilotTagsRemove: always("SYNC"),
  SyncPilotVariantsCreate: always("SYNC"),
  SyncPilotVariantsUpdate: withTracking("SYNC"),
  SyncPilotFileReferences: always("SYNC"),
  SyncPilotFileDelete: always("SYNC"),
  SyncPilotReorderMedia: always("SYNC"),
  SyncPilotVariantMediaAttach: always("SYNC"),
  SyncPilotVariantMediaDetach: always("SYNC"),
  SyncPilotPublish: always("SYNC"),
  SyncPilotStagedUpload: always("SYNC"),
  // Removals.
  SyncPilotVariantsDelete: always("SYNC", "DELETE"),
  SyncPilotProductDelete: always("SYNC", "DELETE"),
  // The old plan path's three.
  SyncPilotProductUpdate: always("SYNC"),
  SyncPilotVariantUpdate: always("SYNC"),
  SyncPilotInventorySet: always("SYNC", "INVENTORY"),
};

export type GraphqlOperation = {
  type: "query" | "mutation" | "subscription";
  name?: string;
};

/**
 * The operations a document defines, read the way a GraphQL parser reads its top
 * level: comments and strings removed, then every definition outside braces and
 * parentheses. A shorthand `{ ... }` is an anonymous query; fragments are skipped.
 */
export function graphqlOperations(document: string): GraphqlOperation[] {
  const text = document
    .replace(/"""[\s\S]*?"""/g, " ")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, " ")
    .replace(/#[^\n\r]*/g, " ");
  const operations: GraphqlOperation[] = [];
  let depth = 0;
  let pending: GraphqlOperation | null = null;
  let fragment = false;
  let expectName = false;
  const token = /[{}()[\]]|[_A-Za-z][_0-9A-Za-z]*|\S/g;
  for (const [word] of text.matchAll(token)) {
    if (word === "{" || word === "(" || word === "[") {
      if (word === "{" && depth === 0) {
        if (pending) operations.push(pending);
        else if (!fragment) operations.push({ type: "query" });
        pending = null;
        fragment = false;
      }
      expectName = false;
      depth++;
      continue;
    }
    if (word === "}" || word === ")" || word === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    if (word === "query" || word === "mutation" || word === "subscription") {
      if (!pending && !fragment) {
        pending = { type: word };
        expectName = true;
        continue;
      }
    }
    if (word === "fragment" && !pending) {
      fragment = true;
      expectName = false;
      continue;
    }
    if (expectName && pending && /^[_A-Za-z]/.test(word)) pending.name = word;
    expectName = false;
  }
  return operations;
}

export type GateRequest = {
  /** The caller says this writes; a mutation document writes whatever it says. */
  write?: boolean;
  inventory?: boolean;
  /** Required with a write; missing counts as automatic. */
  trigger?: WriteTrigger;
  kind?: "delete";
};

export type GateVerdict =
  | { write: false; gates: readonly Gate[] }
  | { write: true; operation: string | undefined; gates: readonly Gate[] }
  | { refused: "UNKNOWN_MUTATION"; operation: string | undefined };

/** The gates this request must pass, from its document first and its options second. */
export function requiredGates(
  document: string,
  variables: Record<string, unknown> = {},
  options: GateRequest = {},
): GateVerdict {
  const operations = graphqlOperations(document);
  const writes = operations.filter((operation) => operation.type !== "query");
  const gates = new Set<Gate>();
  let operation: string | undefined;
  if (writes.length) {
    operation = writes[0].name;
    const rule = operation ? WRITE_GATES[operation] : undefined;
    // One unknown mutation, or a mutation beside any other operation, is never sent.
    if (operations.length !== 1 || !rule)
      return { refused: "UNKNOWN_MUTATION", operation };
    for (const gate of rule(variables)) gates.add(gate);
  }
  const write = writes.length > 0 || !!options.write;
  if (!write) return { write: false, gates: [] };
  gates.add("SYNC");
  if (options.inventory) gates.add("INVENTORY");
  if (options.kind === "delete") gates.add("DELETE");
  if (options.trigger !== "owner") gates.add("AUTOMATIC");
  return { write: true, operation, gates: [...gates] };
}

/** The first gate a request needs that is closed, if any. */
export function closedGate(
  gates: readonly Gate[],
  switches: Switches = writeGates(),
): Gate | undefined {
  const order: Gate[] = ["SYNC", "INVENTORY", "AUTOMATIC", "DELETE"];
  return order.find((gate) => gates.includes(gate) && !switches[gate]);
}

/** The error code a closed gate produces, kept as callers already know it. */
export const GATE_CODES: Readonly<Record<Gate, string>> = {
  SYNC: "WRITES_DISABLED",
  INVENTORY: "WRITES_DISABLED",
  AUTOMATIC: "AUTOMATIC_DISABLED",
  DELETE: "DELETES_DISABLED",
};
export const GATE_MESSAGES: Readonly<Record<Gate, string>> = {
  SYNC: "Shopify writes are disabled by the environment release gate.",
  INVENTORY: "Inventory writes are disabled by the environment release gate.",
  AUTOMATIC:
    "Automatic sync is disabled by the environment release gate; only an owner's action may write.",
  DELETE: "Product deletes are disabled by the environment release gate.",
};
/** Codes that mean a switch was closed, never that the work itself failed. */
export const CLOSED_GATE_CODES: ReadonlySet<string> = new Set([
  "WRITES_DISABLED",
  "INVENTORY_DISABLED",
  "AUTOMATIC_DISABLED",
  "DELETES_DISABLED",
]);
