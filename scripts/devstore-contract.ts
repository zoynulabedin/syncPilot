/**
 * Contract tests on a development store (WPAS-v2 section 14, stage 4), the stock cases
 * of package 2: T1, T2 for the app's own adjustments, T3, T4, T5, T11, T12, T16, T18;
 * package 3's product field cases T8 and T13; package 4's copy cases, run as their
 * own group after them when named with --copy-cases (scripts/lib/contract-copies.ts):
 * T2 for creates and updates, T6, T7 for the marker and a resend, T10, T15, T17;
 * package 5's T7R, T7's rewrite part; package 6's T9 (images, except its delete part);
 * and package 7's T14 with the delete parts of T2 and T9, which run last as the test
 * product's delete. Later packages add their cases here.
 *
 * It refuses unless `shop.plan.partnerDevelopment` is true on the named shop, and uses
 * only the one product it creates. Writes go through shopifyRequest with the run's own
 * switches, under trigger owner: set SYNC_WRITE_ENABLED and INVENTORY_WRITE_ENABLED to
 * "true" for this process only, and never AUTOMATIC_SYNC_ENABLED. With
 * PRODUCT_DELETE_ENABLED also "true" it deletes its product at the end; otherwise it
 * says which product to delete by hand. Run in the order given; it stops on T1.
 *
 *   SYNC_WRITE_ENABLED=true INVENTORY_WRITE_ENABLED=true \
 *     npm run contract:devstore -- --shop example-dev.myshopify.com [--location gid://shopify/Location/1]
 *     [--cases T1,T4] [--copy-cases T2,T6,T7,T10,T15,T17|all] [--no-prompts]
 *     [--report contract-report.json]
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { classifyRead } from "../app/domain/stock-sync";
import {
  LOCATIONS_QUERY,
  STOCK_ACTIVATE_MUTATION,
  STOCK_APPLY_MUTATION,
  STOCK_READ_QUERY,
} from "../app/domain/sync-operations";
import { writeGates } from "../app/domain/write-gates";
import { caseT9 } from "./lib/contract-images";
import {
  caseT13,
  caseT8,
  type Request as ProductRequest,
} from "./lib/contract-products";
import {
  PREFLIGHT_QUERY,
  PRODUCT_SET_MUTATION,
} from "../app/domain/first-copy-operations";
import { COPY_CASES, runCopyCase, type CopyCase } from "./lib/contract-copies";
import { caseT14, type DeleteRequest } from "./lib/contract-deletes";
import { caseT7Rewrite, type RewriteRequest } from "./lib/contract-variants";

// Appendix A, verbatim: the preflight read and the create (package 4 keeps both in
// first-copy-operations.ts), the variant update, the delete.
export { PREFLIGHT_QUERY };
const VARIANTS_UPDATE_MUTATION = `#graphql
  mutation SyncPilotVariantsUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants, allowPartialUpdates: false) {
      product { id updatedAt }
      productVariants {
        id
        sku
        price
        compareAtPrice
        taxable
        inventoryPolicy
        updatedAt
        barcodes(first: 5) { nodes { value type } }
        selectedOptions { name value optionValue { id } }
        inventoryItem { id tracked requiresShipping measurement { weight { value unit } } }
      }
      userErrors { code field message }
    }
  }
`;
const PRODUCT_DELETE_MUTATION = `#graphql
  mutation SyncPilotProductDelete($input: ProductDeleteInput!, $synchronous: Boolean) {
    productDelete(input: $input, synchronous: $synchronous) {
      deletedProductId
      productDeleteOperation { id status deletedProductId userErrors { field message } }
      userErrors { field message }
    }
  }
`;

/** Every case, in section 14's order: the stock cases and the product cases with them. */
export const STOCK_CASES = [
  "T1",
  "T2",
  "T3",
  "T4",
  "T5",
  // T7's rewrite part (package 5); T7's marker and resend parts are package 4's.
  "T7R",
  "T8",
  "T9",
  "T11",
  "T12",
  "T13",
  // Package 7: T14 runs last, as the test product's delete (runContract's finally).
  "T14",
  "T16",
  "T18",
] as const;
type Case = (typeof STOCK_CASES)[number];

export class ContractRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractRefused";
  }
}

type Request = (
  shop: string,
  document: string,
  variables?: Record<string, unknown>,
  options?: Record<string, unknown>,
) => Promise<unknown>;
export type ContractDeps = {
  request: Request;
  /** Deliveries this server received for the shop since a time, from WebhookEvent. */
  deliveries: (
    shop: string,
    since: Date,
    resourceIds: string[],
  ) => Promise<
    {
      topic: string;
      resourceId: string | null;
      signedUpdatedAt: Date | null;
      receivedAt: Date;
    }[]
  >;
  ask: ((question: string) => Promise<string>) | null;
  wait: (ms: number) => Promise<void>;
  now: () => Date;
  log: (line: string) => void;
  /** The requestedQueryCost the client last saw for an operation (T15). */
  cost?: (operation: string) => number | null;
  /** Package 6 (T9): the staged upload's byte transfer; the global fetch when absent. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
};
export type ContractOptions = {
  shop: string;
  locationId?: string;
  cases?: string[];
  /** Package 4's copy cases, run after the stock cases; "all" runs every one. */
  copyCases?: string[];
  report?: string;
};
type Result = {
  case: Case;
  status: "PASS" | "FAIL" | "RECORDED" | "SKIPPED";
  details: Record<string, unknown>;
};

const owner = { trigger: "owner" as const, lane: "stock" };
type Variant = {
  id: string;
  inventoryPolicy: string;
  inventoryItem: { id: string; tracked: boolean };
};

/** Refuses unless the named shop says it is a partner development store. */
export async function assertDevelopmentStore(shop: string, request: Request) {
  const data = (await request(
    shop,
    PREFLIGHT_QUERY,
    {},
    { lane: "stock" },
  )) as {
    shop?: {
      myshopifyDomain?: string;
      plan?: { partnerDevelopment?: boolean };
    };
  };
  if (data?.shop?.myshopifyDomain !== shop)
    throw new ContractRefused(
      `The store answering is ${data?.shop?.myshopifyDomain ?? "unknown"}, not ${shop}. Nothing was written.`,
    );
  if (data.shop.plan?.partnerDevelopment !== true)
    throw new ContractRefused(
      `${shop} is not a partner development store. The contract tests run only on a development store. Nothing was written.`,
    );
  return data;
}

/**
 * Runs the stock contract cases on one development store with one product it creates.
 * Everything it learns is in the returned report, and in the file when one is named.
 */
export async function runContract(
  options: ContractOptions,
  deps: ContractDeps,
) {
  const { shop, request, log } = { shop: options.shop, ...deps };
  const preflight = await assertDevelopmentStore(shop, request);
  const switches = writeGates();
  if (!switches.SYNC || !switches.INVENTORY)
    throw new ContractRefused(
      "Set SYNC_WRITE_ENABLED=true and INVENTORY_WRITE_ENABLED=true for this run only. Nothing was written.",
    );
  if (switches.AUTOMATIC)
    throw new ContractRefused(
      "Leave AUTOMATIC_SYNC_ENABLED off for the contract run; its writes are an owner's. Nothing was written.",
    );
  const wanted = (options.cases?.length ? options.cases : [...STOCK_CASES]).map(
    (c) => c.toUpperCase(),
  );
  const unknown = wanted.filter(
    (c) => !(STOCK_CASES as readonly string[]).includes(c),
  );
  if (unknown.length)
    throw new ContractRefused(`Unknown cases: ${unknown.join(", ")}.`);
  // T1 always runs first, whatever --cases says: no other write case runs without it.
  const cases = STOCK_CASES.filter((c) => c === "T1" || wanted.includes(c));
  const copyWanted = (options.copyCases ?? []).map((c) => c.toUpperCase());
  const copyCases: CopyCase[] = copyWanted.includes("ALL")
    ? [...COPY_CASES]
    : COPY_CASES.filter((c) => copyWanted.includes(c));
  const unknownCopy = copyWanted.filter(
    (c) => c !== "ALL" && !(COPY_CASES as readonly string[]).includes(c),
  );
  if (unknownCopy.length)
    throw new ContractRefused(`Unknown copy cases: ${unknownCopy.join(", ")}.`);

  const location = options.locationId ?? (await firstLocation(shop, request));
  const startedAt = deps.now();
  const product = await createProduct(shop, request, deps.now());
  log(`Created test product ${product.id} (draft) at ${location}.`);
  const results: Result[] = [];
  const copyResults: Awaited<ReturnType<typeof runCopyCase>>[] = [];
  const copyProducts: string[] = [];
  const report = {
    shop,
    location,
    product: product.id,
    startedAt: startedAt.toISOString(),
    results,
    copyResults,
    copyProducts,
    productDeleted: false,
  };
  const deny = product.variants.find((v) => v.inventoryPolicy === "DENY")!;
  const allow = product.variants.find((v) => v.inventoryPolicy === "CONTINUE")!;
  const tools = stockTools(shop, location, request);
  try {
    for (const variant of product.variants) {
      await tools.activate(variant.inventoryItem.id);
      await tools.setTo(variant.inventoryItem.id, 10);
    }
    for (const name of cases) {
      if (name === "T14") continue;
      log(`Running ${name}.`);
      const result = await runCase(name, {
        shop,
        product,
        deny,
        allow,
        tools,
        deps,
        startedAt,
        scopes: scopesOf(preflight),
      });
      results.push(result);
      log(`${name}: ${result.status}`);
      if (name === "T1" && result.status !== "PASS") {
        log(
          "T1 failed: stop. Stock writes stay off until a new recovery rule exists.",
        );
        break;
      }
    }
    const stopped = results.some((r) => r.case === "T1" && r.status !== "PASS");
    for (const name of stopped ? [] : copyCases) {
      log(`Running copy case ${name}.`);
      const result = await runCopyCase(
        name,
        {
          request: (document, variables, options) =>
            request(shop, document, variables, options) as never,
          deliveries: (since, ids) => deps.deliveries(shop, since, ids),
          ask: deps.ask,
          wait: deps.wait,
          now: deps.now,
          cost: deps.cost ?? (() => null),
          location,
        },
        copyProducts,
      );
      copyResults.push(result);
      log(`${name} (copy): ${result.status}`);
    }
  } finally {
    // Package 7: T14 and the delete parts of T2 and T9 are this delete.
    const t14 =
      cases.includes("T14") &&
      results.every((r) => r.case !== "T1" || r.status === "PASS");
    if (t14 && !switches.DELETE)
      results.push({
        case: "T14",
        status: "SKIPPED",
        details: { reason: "Set PRODUCT_DELETE_ENABLED=true for this run only." },
      });
    if (switches.DELETE && t14) {
      log("Running T14.");
      const details = await caseT14({
        request: (<T>(document: string, variables: Record<string, unknown>) =>
          request(shop, document, variables, {
            trigger: "owner",
            kind: "delete",
          }) as Promise<T>) as DeleteRequest,
        productId: product.id,
        items: product.variants.map((v) => v.inventoryItem.id),
        deliveries: (since, ids) => deps.deliveries(shop, since, ids),
        ask: deps.ask,
        fetchStatus: async (url) => {
          try {
            return (await fetch(url, { method: "HEAD" })).status;
          } catch {
            return null;
          }
        },
        wait: deps.wait,
        now: deps.now,
      });
      results.push({ case: "T14", status: "RECORDED", details });
      report.productDeleted = details.deleted;
      log(`T14: RECORDED`);
    } else if (switches.DELETE) {
      const data = (await request(
        shop,
        PRODUCT_DELETE_MUTATION,
        { input: { id: product.id }, synchronous: true },
        { trigger: "owner", kind: "delete" },
      )) as { productDelete?: { deletedProductId?: string | null } };
      report.productDeleted =
        data.productDelete?.deletedProductId === product.id;
    }
    log(
      report.productDeleted
        ? `Deleted the test product ${product.id}.`
        : `Delete the draft test product ${product.id} by hand in ${shop}.`,
    );
    for (const id of copyProducts) {
      if (switches.DELETE)
        await request(
          shop,
          PRODUCT_DELETE_MUTATION,
          { input: { id }, synchronous: true },
          { trigger: "owner", kind: "delete" },
        );
      else log(`Delete the copy-case product ${id} by hand in ${shop}.`);
    }
    if (options.report)
      writeFileSync(options.report, JSON.stringify(report, null, 2));
  }
  return report;
}

async function firstLocation(shop: string, request: Request) {
  const data = (await request(
    shop,
    LOCATIONS_QUERY,
    { after: null },
    { lane: "stock" },
  )) as {
    locations: { nodes: { id: string; isActive: boolean }[] };
  };
  const active = data.locations.nodes.find((node) => node.isActive);
  if (!active) throw new ContractRefused(`${shop} has no active location.`);
  return active.id;
}

/** One draft product with two tracked variants, DENY and CONTINUE, and no quantities. */
async function createProduct(shop: string, request: Request, now: Date) {
  const data = (await request(
    shop,
    PRODUCT_SET_MUTATION,
    {
      input: {
        title: `SyncPilot contract test ${now.toISOString()}`,
        status: "DRAFT",
        productOptions: [
          {
            name: "Policy",
            position: 1,
            values: [{ name: "Deny" }, { name: "Continue" }],
          },
        ],
        variants: (["Deny", "Continue"] as const).map((name, index) => ({
          optionValues: [{ optionName: "Policy", name }],
          position: index + 1,
          price: "1.00",
          inventoryPolicy: name === "Deny" ? "DENY" : "CONTINUE",
          inventoryItem: { tracked: true },
        })),
      },
      identifier: null,
      synchronous: true,
      variantsFirst: 10,
      mediaFirst: 1,
    },
    { trigger: "owner" },
  )) as {
    productSet: {
      product: { id: string; variants: { nodes: Variant[] } } | null;
      userErrors: { code: string; message: string }[];
    };
  };
  const created = data.productSet.product;
  if (!created || data.productSet.userErrors.length)
    throw new Error(
      `The test product was not created: ${JSON.stringify(data.productSet.userErrors)}`,
    );
  return { id: created.id, variants: created.variants.nodes };
}

type Level = {
  available: number;
  committed: number;
  quantityUpdatedAt: string | null;
  levelUpdatedAt: string | null;
  kind: string;
  raw: unknown;
};

function stockTools(shop: string, location: string, request: Request) {
  const read = async (item: string): Promise<Level> => {
    const data = (await request(
      shop,
      STOCK_READ_QUERY,
      { itemIds: [item], locationId: location },
      { lane: "stock" },
    )) as {
      nodes: ({
        inventoryLevel?: {
          updatedAt?: string;
          quantities?: {
            name: string;
            quantity: number;
            updatedAt: string | null;
          }[];
        } | null;
      } | null)[];
    };
    const node = data.nodes[0];
    const classified = classifyRead(node);
    const quantity = (name: string) =>
      node?.inventoryLevel?.quantities?.find((q) => q.name === name);
    return {
      kind: classified.kind,
      available: quantity("available")?.quantity ?? NaN,
      committed: quantity("committed")?.quantity ?? NaN,
      quantityUpdatedAt: quantity("available")?.updatedAt ?? null,
      levelUpdatedAt: node?.inventoryLevel?.updatedAt ?? null,
      raw: node,
    };
  };
  const apply = async (
    item: string,
    delta: number,
    from: number,
    key = randomUUID(),
  ) => {
    const variables = {
      input: {
        name: "available",
        reason: "correction",
        referenceDocumentUri: `gid://syncpilot/StockOp/${key}`,
        changes: [
          {
            delta,
            changeFromQuantity: from,
            inventoryItemId: item,
            locationId: location,
          },
        ],
      },
      idempotencyKey: key,
    };
    const data = (await request(shop, STOCK_APPLY_MUTATION, variables, {
      ...owner,
      inventory: true,
    })) as {
      inventoryAdjustQuantities: {
        inventoryAdjustmentGroup: { id: string; createdAt: string } | null;
        userErrors: { code: string; message: string }[];
      };
    };
    return { key, variables, payload: data.inventoryAdjustQuantities };
  };
  return {
    read,
    apply,
    /** Resends exactly these variables, as RESOLVE does. */
    resend: async (variables: Record<string, unknown>) =>
      (
        (await request(shop, STOCK_APPLY_MUTATION, variables, {
          ...owner,
          inventory: true,
        })) as {
          inventoryAdjustQuantities: {
            inventoryAdjustmentGroup: { id: string; createdAt: string } | null;
            userErrors: { code: string }[];
          };
        }
      ).inventoryAdjustQuantities,
    activate: async (item: string) =>
      request(
        shop,
        STOCK_ACTIVATE_MUTATION,
        {
          inventoryItemId: item,
          locationId: location,
          idempotencyKey: randomUUID(),
        },
        { ...owner, inventory: true },
      ),
    setTo: async (item: string, target: number) => {
      const now = await read(item);
      if (now.available === target) return now;
      await apply(item, target - now.available, now.available);
      return read(item);
    },
  };
}

type CaseContext = {
  shop: string;
  product: { id: string; variants: Variant[] };
  deny: Variant;
  allow: Variant;
  tools: ReturnType<typeof stockTools>;
  deps: ContractDeps;
  startedAt: Date;
  /** Package 6 (T9): the app's access scopes on the shop, from the preflight read. */
  scopes: string[];
};
const scopesOf = (preflight: unknown) =>
  (
    (preflight as { currentAppInstallation?: { accessScopes?: { handle: string }[] } })
      .currentAppInstallation?.accessScopes ?? []
  ).map((scope) => scope.handle);

/** Asks a person to do something in the admin; with no prompts, the case is skipped. */
async function person(ctx: CaseContext, instruction: string) {
  if (!ctx.deps.ask) return false;
  await ctx.deps.ask(`${instruction}\nPress Enter when done. `);
  return true;
}

async function runCase(name: Case, ctx: CaseContext): Promise<Result> {
  const { tools, deps } = ctx;
  const item = ctx.deny.inventoryItem.id;
  // The product cases' requests: this shop, the run's own switches, trigger owner.
  const products = (<T>(document: string, variables: Record<string, unknown>) =>
    deps.request(ctx.shop, document, variables, {
      trigger: "owner",
    }) as Promise<T>) as ProductRequest;
  switch (name) {
    case "T14":
      // Runs last, as the test product's delete (runContract's finally).
      return { case: name, status: "SKIPPED", details: {} };
    case "T7R": {
      // "Use store A's" through identifier.id: matched variants keep ids, items, stock.
      if (!writeGates().DELETE)
        return {
          case: name,
          status: "SKIPPED",
          details: {
            reason:
              "needs PRODUCT_DELETE_ENABLED=true for this run: a rewrite removes any variant its list omits",
          },
        };
      const rewrite = (<T>(document: string, variables: Record<string, unknown>) =>
        deps.request(ctx.shop, document, variables, {
          trigger: "owner",
          inventory: true,
        }) as Promise<T>) as RewriteRequest;
      const { pass, result } = await caseT7Rewrite(
        rewrite,
        ctx.product.id,
        async (variantItem) => (await tools.read(variantItem)).available,
      );
      return { case: name, status: pass ? "PASS" : "FAIL", details: result };
    }
    case "T8": {
      // Product field round trips; a pass's SEO input must keep the untouched sub-field.
      const trips = await caseT8(products, ctx.product.id);
      return {
        case: name,
        status: trips.some((t) => t.untouched?.required && !t.untouched.survived)
          ? "FAIL"
          : "RECORDED",
        details: { trips },
      };
    }
    case "T9": {
      // Images, except the delete part (package 7). Records only: an error is its
      // result, and the run goes on to the next case.
      const result = await caseT9(
        products,
        ctx.product.id,
        ctx.product.variants.map((v) => v.id),
        {
          fetch: deps.fetch ?? ((url, init) => fetch(url, init)),
          wait: deps.wait,
          now: deps.now,
          scopes: ctx.scopes,
          deliveries: async (since, ids) =>
            (await deps.deliveries(ctx.shop, since, ids)).filter(
              (row) => row.topic === "PRODUCTS_UPDATE",
            ).length,
          createWithFiles: async (input) =>
            (
              (await deps.request(
                ctx.shop,
                PRODUCT_SET_MUTATION,
                { input, identifier: null, synchronous: true, variantsFirst: 10, mediaFirst: 10 },
                { trigger: "owner" },
              )) as {
                productSet: {
                  product: { id: string; variants: { nodes: { id: string }[] } } | null;
                  userErrors: { code?: string | null; message: string }[];
                };
              }
            ).productSet,
        },
      ).catch((error: unknown) => ({
        status: "FAIL" as const,
        report: {
          error: error instanceof Error ? error.message : String(error),
          created: [] as string[],
        } as Record<string, unknown>,
      }));
      // The second draft product T9 made goes as the test product does.
      for (const id of result.report.created as string[])
        if (writeGates().DELETE)
          await deps.request(
            ctx.shop,
            PRODUCT_DELETE_MUTATION,
            { input: { id }, synchronous: true },
            { trigger: "owner", kind: "delete" },
          );
        else deps.log(`Delete the draft T9 product ${id} by hand in ${ctx.shop}.`);
      return { case: name, status: result.status, details: result.report };
    }
    case "T13": {
      // Which edits fire products/update and move updatedAt.
      const edits = await caseT13(
        products,
        ctx.product.id,
        async (since) =>
          (await deps.deliveries(ctx.shop, since, [ctx.product.id])).filter(
            (row) => row.topic === "PRODUCTS_UPDATE",
          ).length,
        30_000,
        deps.wait,
      );
      return { case: name, status: "RECORDED", details: { edits } };
    }
    case "T1": {
      // Same-key resend after a success answers success though the number has moved.
      const before = await tools.read(item);
      const first = await tools.apply(item, 1, before.available);
      const moved = await tools.apply(item, 1, before.available + 1);
      const replay = await tools.resend(first.variables);
      const after = await tools.read(item);
      const pass =
        !!first.payload.inventoryAdjustmentGroup &&
        !!moved.payload.inventoryAdjustmentGroup &&
        replay.userErrors.length === 0 &&
        replay.inventoryAdjustmentGroup?.id ===
          first.payload.inventoryAdjustmentGroup.id &&
        after.available === before.available + 2;
      return {
        case: name,
        status: pass ? "PASS" : "FAIL",
        details: {
          before: before.available,
          after: after.available,
          first: first.payload,
          moved: moved.payload,
          replay,
        },
      };
    }
    case "T2": {
      // Own adjustments: which deliveries arrive, and how many.
      const since = deps.now();
      const before = await tools.read(item);
      await tools.apply(item, -1, before.available);
      await tools.apply(item, 1, before.available - 1);
      await deps.wait(30_000);
      const received = await deps.deliveries(ctx.shop, since, [
        item,
        ctx.product.id,
      ]);
      return {
        case: name,
        status: "RECORDED",
        details: {
          writes: 2,
          byTopic: received.reduce<Record<string, number>>((count, row) => {
            count[row.topic] = (count[row.topic] ?? 0) + 1;
            return count;
          }, {}),
        },
      };
    }
    case "T3": {
      // Which actions fire inventory_levels/update.
      const actions = [
        "sell one unit of the Deny variant online (a test order)",
        "cancel that order",
        "refund it with restock",
        "process a return of a fulfilled unit",
        "edit the Deny variant's available by hand",
        "transfer one unit to or from another location",
        "hold one unit on a draft order",
        "change only committed (fulfil an unfulfilled unit)",
        "on a store with a second, unmapped location: place an online order and note which location it moves",
      ];
      const observed: Record<string, unknown>[] = [];
      for (const action of actions) {
        const since = deps.now();
        const before = await tools.read(item);
        if (
          !(await person(
            ctx,
            `T3: in ${ctx.shop}, on product ${ctx.product.id}: ${action}.`,
          ))
        )
          return {
            case: name,
            status: "SKIPPED",
            details: { reason: "needs a person; run without --no-prompts" },
          };
        await deps.wait(20_000);
        const after = await tools.read(item);
        const received = await deps.deliveries(ctx.shop, since, [
          item,
          ctx.product.id,
        ]);
        observed.push({
          action,
          before: [before.available, before.committed],
          after: [after.available, after.committed],
          deliveries: received.map((r) => r.topic),
        });
      }
      return { case: name, status: "RECORDED", details: { observed } };
    }
    case "T4": {
      // Read-after-write lag.
      const lags: Record<string, unknown>[] = [];
      for (const delay of [0, 100, 1_000, 5_000, 30_000]) {
        const before = await tools.read(item);
        const write = await tools.apply(item, 1, before.available);
        await deps.wait(delay);
        const after = await tools.read(item);
        lags.push({
          delay,
          expected: before.available + 1,
          read: after.available,
          current: after.available === before.available + 1,
          groupCreatedAt: write.payload.inventoryAdjustmentGroup?.createdAt,
          quantityUpdatedAt: after.quantityUpdatedAt,
        });
      }
      return { case: name, status: "RECORDED", details: { lags } };
    }
    case "T5": {
      // From 0 by -1 under DENY and CONTINUE; on_hand and the storefront need a person.
      const answers: Record<string, unknown>[] = [];
      for (const variant of [ctx.deny, ctx.allow]) {
        const zero = await tools.setTo(variant.inventoryItem.id, 0);
        const write = await tools.apply(
          variant.inventoryItem.id,
          -1,
          zero.available,
        );
        const after = await tools.read(variant.inventoryItem.id);
        answers.push({
          policy: variant.inventoryPolicy,
          group: !!write.payload.inventoryAdjustmentGroup,
          codes: write.payload.userErrors.map((e) => e.code),
          available: after.available,
        });
      }
      const looked = await person(
        ctx,
        `T5: in ${ctx.shop}, note on_hand for both variants of ${ctx.product.id} in the admin, and whether the storefront offers each (publish to the Online Store first).`,
      );
      for (const variant of [ctx.deny, ctx.allow])
        await tools.setTo(variant.inventoryItem.id, 10);
      return {
        case: name,
        status: "RECORDED",
        details: {
          answers,
          onHandAndStorefront: looked ? "noted by the person" : "skipped",
        },
      };
    }
    case "T11": {
      // committed for online, POS and draft orders, and transfers.
      const kinds = [
        "an online order",
        "a POS order",
        "a draft order (not completed)",
        "a transfer out of this location",
      ];
      const observed: Record<string, unknown>[] = [];
      for (const kind of kinds) {
        const before = await tools.read(item);
        if (
          !(await person(
            ctx,
            `T11: in ${ctx.shop}, take one unit of the Deny variant of ${ctx.product.id} through ${kind}.`,
          ))
        )
          return {
            case: name,
            status: "SKIPPED",
            details: { reason: "needs a person; run without --no-prompts" },
          };
        await deps.wait(10_000);
        const after = await tools.read(item);
        observed.push({
          kind,
          available: after.available - before.available,
          committed: after.committed - before.committed,
        });
      }
      return { case: name, status: "RECORDED", details: { observed } };
    }
    case "T12": {
      // Do the four times move together on an app write, and how precise are they.
      const since = deps.now();
      const before = await tools.read(item);
      const write = await tools.apply(item, -1, before.available);
      await deps.wait(20_000);
      const after = await tools.read(item);
      const received = await deps.deliveries(ctx.shop, since, [item]);
      const sale = await person(
        ctx,
        `T12: in ${ctx.shop}, sell one unit of the Deny variant of ${ctx.product.id}.`,
      );
      let saleTimes: Record<string, unknown> | null = null;
      if (sale) {
        const saleSince = deps.now();
        await deps.wait(20_000);
        const sold = await tools.read(item);
        const saleDeliveries = await deps.deliveries(ctx.shop, saleSince, [
          item,
        ]);
        saleTimes = {
          levelUpdatedAt: sold.levelUpdatedAt,
          quantityUpdatedAt: sold.quantityUpdatedAt,
          delivered: saleDeliveries.map(
            (r) => r.signedUpdatedAt?.toISOString() ?? null,
          ),
        };
      }
      return {
        case: name,
        status: "RECORDED",
        details: {
          appWrite: {
            groupCreatedAt:
              write.payload.inventoryAdjustmentGroup?.createdAt ?? null,
            levelUpdatedAt: after.levelUpdatedAt,
            quantityUpdatedAt: after.quantityUpdatedAt,
            delivered: received.map(
              (r) => r.signedUpdatedAt?.toISOString() ?? null,
            ),
          },
          sale: saleTimes,
        },
      };
    }
    case "T16": {
      // Tracking off and on: the stored number, and an adjust while untracked.
      const before = await tools.read(item);
      const track = (tracked: boolean) =>
        deps.request(
          ctx.shop,
          VARIANTS_UPDATE_MUTATION,
          {
            productId: ctx.product.id,
            variants: [{ id: ctx.deny.id, inventoryItem: { tracked } }],
          },
          { trigger: "owner", inventory: true },
        );
      await track(false);
      const off = await tools.read(item);
      const write = await tools.apply(item, -1, before.available);
      await track(true);
      const on = await tools.read(item);
      return {
        case: name,
        status: "RECORDED",
        details: {
          before: before.available,
          whileUntracked: { kind: off.kind, raw: off.raw },
          adjustWhileUntracked: {
            group: !!write.payload.inventoryAdjustmentGroup,
            codes: write.payload.userErrors.map((e) => e.code),
          },
          back: { kind: on.kind, available: on.available },
        },
      };
    }
    case "T18": {
      // A hand edit: absolute or delta, and on a stale page.
      const start = await tools.setTo(item, 10);
      if (
        !(await person(
          ctx,
          `T18: open the inventory of the Deny variant of ${ctx.product.id} in ${ctx.shop}'s admin and leave the page open, unchanged.`,
        ))
      )
        return {
          case: name,
          status: "SKIPPED",
          details: { reason: "needs a person; run without --no-prompts" },
        };
      await tools.apply(item, -1, start.available);
      await person(
        ctx,
        `T18: on that page, which still shows ${start.available}, type ${start.available + 5} and save.`,
      );
      await deps.wait(5_000);
      const after = await tools.read(item);
      const typed = start.available + 5;
      return {
        case: name,
        status: "RECORDED",
        details: {
          typed,
          result: after.available,
          reading:
            after.available === typed
              ? "ABSOLUTE"
              : after.available === typed - 1
                ? "DELTA"
                : "OTHER",
        },
      };
    }
  }
}

function parseArguments(
  argv: string[],
): ContractOptions & { prompts: boolean } {
  const value = (flag: string) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const shop = value("--shop");
  if (!shop)
    throw new ContractRefused(
      "Name the development store: --shop example.myshopify.com",
    );
  return {
    shop: shop.trim().toLowerCase(),
    locationId: value("--location"),
    cases: value("--cases")
      ?.split(",")
      .map((c) => c.trim())
      .filter(Boolean),
    copyCases: value("--copy-cases")
      ?.split(",")
      .map((c) => c.trim())
      .filter(Boolean),
    report: value("--report") ?? `contract-report-${shop}-${Date.now()}.json`,
    prompts: !argv.includes("--no-prompts"),
  };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const [{ shopifyRequest, requestedCost }, { default: prisma }] = await Promise.all([
    import("../app/services/shopify-client.server"),
    import("../app/db.server"),
  ]);
  const prompt = options.prompts
    ? createInterface({ input: process.stdin, output: process.stdout })
    : null;
  try {
    const report = await runContract(options, {
      request: shopifyRequest as Request,
      deliveries: (shop, since, resourceIds) =>
        prisma.webhookEvent.findMany({
          where: {
            shopDomain: shop,
            receivedAt: { gte: since },
            resourceId: { in: resourceIds },
          },
          select: {
            topic: true,
            resourceId: true,
            signedUpdatedAt: true,
            receivedAt: true,
          },
          orderBy: { receivedAt: "asc" },
        }),
      ask: prompt ? (question) => prompt.question(question) : null,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => new Date(),
      log: (line) => console.log(line),
      cost: requestedCost,
    });
    console.log(JSON.stringify(report, null, 2));
    console.log(`Report written to ${options.report}.`);
  } finally {
    prompt?.close();
    await prisma.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
