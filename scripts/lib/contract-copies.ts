/**
 * Contract cases for the first copy (WPAS-v2 section 14, package 4): T2 for creates and
 * updates, T6, T7 for the marker and a resend, T10, T15 and T17, for
 * scripts/devstore-contract.ts, which refuses unless the shop is a development store.
 * They touch only products they create, or ones a person names when asked, and report
 * what Shopify did; they decide nothing. Each takes the script's own request function
 * for one shop, so the write gates and the shop's own token still apply. Writes run
 * under trigger owner.
 */
import { randomUUID } from "node:crypto";
import {
  NEW_PRODUCT_CLASSIFY_QUERY,
  PREVIEW_PRODUCTS_QUERY,
  PRODUCT_BY_PAIR_ID_QUERY,
  PRODUCT_PUBLICATIONS_QUERY,
  PRODUCT_SET_MUTATION,
  PUBLICATIONS_QUERY,
  SWITCH_ON_LOCATIONS_QUERY,
} from "../../app/domain/first-copy-operations";
import { buildCreate, excludedKind, type OriginRead } from "../../app/domain/first-copy";
import {
  PRODUCT_CORE_QUERY,
  PRODUCT_FIELDS_MUTATION,
  PRODUCT_MEDIA_QUERY,
} from "../../app/domain/product-operations";
import {
  PRODUCT_VARIANTS_QUERY,
  STOCK_ACTIVATE_MUTATION,
  STOCK_APPLY_MUTATION,
  STOCK_READ_QUERY,
} from "../../app/domain/sync-operations";

/** Run as their own group after the stock cases; T2 here is its product half, creates and updates. */
export const COPY_CASES = ["T2", "T6", "T7", "T10", "T15", "T17"] as const;
export type CopyCase = (typeof COPY_CASES)[number];

export type CopyRequest = <T>(
  document: string,
  variables?: Record<string, unknown>,
  options?: Record<string, unknown>,
) => Promise<T>;
export type CopyDeps = {
  request: CopyRequest;
  /** Deliveries this server received for these products since a time. */
  deliveries: (since: Date, ids: string[]) => Promise<{ topic: string }[]>;
  ask: ((question: string) => Promise<string>) | null;
  wait: (ms: number) => Promise<void>;
  now: () => Date;
  /** The requestedQueryCost the client last saw for an operation (T15). */
  cost: (operation: string) => number | null;
  /** The location the stock cases use; a copy's level is looked for there. */
  location: string;
};
type Result = {
  case: string;
  status: "RECORDED" | "PASS" | "FAIL" | "SKIPPED";
  details: Record<string, unknown>;
};
const owner = { trigger: "owner" };

type SetAnswer = {
  productSet: {
    product: {
      id: string;
      status?: string;
      updatedAt?: string;
      media?: { nodes: { id: string }[] };
      variants: {
        nodes: { id: string; inventoryItem: { id: string; tracked: boolean } | null }[];
      };
    } | null;
    productSetOperation: { id: string } | null;
    userErrors: { code?: string | null; message: string }[];
  };
};

/** A one-variant origin read, as the copy would build its create from it. */
function syntheticOrigin(title: string, tracked: boolean | undefined): OriginRead {
  return {
    core: {
      id: "gid://shopify/Product/0",
      title,
      handle: `spm-contract-${randomUUID().slice(0, 8)}`,
      status: "DRAFT",
      descriptionHtml: "<p>SyncPilot contract test</p>",
      vendor: "SyncPilot",
      productType: "Contract",
      tags: ["syncpilot-contract"],
      options: [
        { name: "Size", position: 1, optionValues: [{ name: "One", hasVariants: true }] },
      ],
    },
    variants: [
      {
        id: "gid://shopify/ProductVariant/0",
        sku: `SPM-${randomUUID().slice(0, 8)}`,
        price: "1.00",
        compareAtPrice: null,
        taxable: true,
        inventoryPolicy: "DENY",
        position: 1,
        selectedOptions: [{ name: "Size", value: "One" }],
        inventoryItem:
          tracked === undefined ? null : { id: "gid://shopify/InventoryItem/0", tracked },
      },
    ],
    media: [],
  };
}
/** Sends a create in the copy's own shape, with a new pair id. */
export async function createLikeACopy(
  deps: CopyDeps,
  options: { tracked?: boolean; omitTracked?: boolean; omitStatus?: boolean } = {},
) {
  const linkKey = randomUUID();
  const request = buildCreate(
    syntheticOrigin(`SyncPilot copy contract ${deps.now().toISOString()}`, options.tracked ?? true),
    linkKey,
  );
  const input = { ...request.input };
  if (options.omitStatus) delete input.status;
  if (options.omitTracked)
    input.variants = (input.variants as Record<string, unknown>[]).map((variant) => {
      const item = { ...(variant.inventoryItem as Record<string, unknown>) };
      delete item.tracked;
      return { ...variant, inventoryItem: item };
    });
  const answer = await deps.request<SetAnswer>(
    PRODUCT_SET_MUTATION,
    {
      input,
      identifier: request.identifier,
      synchronous: true,
      variantsFirst: request.variantsFirst,
      mediaFirst: request.mediaFirst,
    },
    owner,
  );
  return { linkKey, input, request, answer: answer.productSet };
}

const byTopic = (rows: { topic: string }[]) =>
  rows.reduce<Record<string, number>>((count, row) => {
    count[row.topic] = (count[row.topic] ?? 0) + 1;
    return count;
  }, {});

/** T2's product half: which deliveries a create and an update cause, and how many. */
export async function caseT2Copies(deps: CopyDeps) {
  const since = deps.now();
  const created = await createLikeACopy(deps);
  const id = created.answer.product?.id;
  if (!id) return { created: false, errors: created.answer.userErrors };
  await deps.wait(30_000);
  const afterCreate = byTopic(await deps.deliveries(since, [id]));
  const updatedSince = deps.now();
  await deps.request(PRODUCT_FIELDS_MUTATION, { product: { id, title: `T2 update ${Date.now()}` } }, owner);
  await deps.wait(30_000);
  return {
    product: id,
    create: afterCreate,
    update: byTopic(await deps.deliveries(updatedSince, [id])),
  };
}

type StockNode = {
  inventoryLevel?: {
    isActive?: boolean;
    quantities?: { name: string; quantity: number }[];
  } | null;
} | null;
async function levelAt(deps: CopyDeps, item: string, location: string) {
  const { nodes } = await deps.request<{ nodes: StockNode[] }>(STOCK_READ_QUERY, {
    itemIds: [item],
    locationId: location,
  }, { lane: "stock" });
  const level = nodes[0]?.inventoryLevel;
  return level
    ? {
        active: level.isActive ?? null,
        available: level.quantities?.find((q) => q.name === "available")?.quantity ?? null,
      }
    : null;
}

/** Runs one copy case. Products it creates are listed in `created`, for the script to delete. */
export async function runCopyCase(
  name: CopyCase,
  deps: CopyDeps,
  created: string[],
): Promise<Result> {
  switch (name) {
    case "T2": {
      const details = await caseT2Copies(deps);
      if ("product" in details && details.product) created.push(details.product);
      return { case: name, status: "RECORDED", details };
    }
    case "T6": {
      // A create with no inventoryQuantities: which levels exist, activation, and tracked's default.
      const { answer } = await createLikeACopy(deps);
      const product = answer.product;
      if (!product) return { case: name, status: "FAIL", details: { errors: answer.userErrors } };
      created.push(product.id);
      const item = product.variants.nodes[0].inventoryItem!.id;
      const { locations } = await deps.request<{
        locations: { nodes: { id: string; isActive: boolean }[] };
      }>(SWITCH_ON_LOCATIONS_QUERY, { after: null });
      const levels: Record<string, unknown> = {};
      for (const location of locations.nodes.filter((l) => l.isActive))
        levels[location.id] = await levelAt(deps, item, location.id);
      await deps.request(
        STOCK_ACTIVATE_MUTATION,
        { inventoryItemId: item, locationId: deps.location, idempotencyKey: randomUUID() },
        { ...owner, inventory: true, lane: "stock" },
      );
      const activated = await levelAt(deps, item, deps.location);
      const untracked = await createLikeACopy(deps, { omitTracked: true });
      if (untracked.answer.product) created.push(untracked.answer.product.id);
      return {
        case: name,
        status: "RECORDED",
        details: {
          levelsAfterCreate: levels,
          afterActivateAtMapped: activated,
          trackedWhenOmitted:
            untracked.answer.product?.variants.nodes[0].inventoryItem?.tracked ?? null,
          omittedErrors: untracked.answer.userErrors,
        },
      };
    }
    case "T7": {
      // The marker in $app with type id: written, a retry updates, a second create is refused,
      // and a resend after a sale changes no GID and no number.
      const first = await createLikeACopy(deps);
      const product = first.answer.product;
      if (!product) return { case: name, status: "FAIL", details: { errors: first.answer.userErrors } };
      created.push(product.id);
      const marker = (
        await deps.request<{ product: { marker?: { value: string } | null } | null }>(
          PRODUCT_CORE_QUERY,
          { id: product.id },
        )
      ).product?.marker?.value ?? null;
      const found = await deps.request<{ productByIdentifier: { id: string } | null }>(
        PRODUCT_BY_PAIR_ID_QUERY,
        { identifier: { customId: { key: "sync_id", value: first.linkKey } } },
      );
      const item = product.variants.nodes[0].inventoryItem!.id;
      await deps.request(
        STOCK_ACTIVATE_MUTATION,
        { inventoryItemId: item, locationId: deps.location, idempotencyKey: randomUUID() },
        { ...owner, inventory: true, lane: "stock" },
      );
      const before = await levelAt(deps, item, deps.location);
      // One sale's worth of stock leaves, as an order would move available.
      if (before?.available !== null && before?.available !== undefined) {
        const key = randomUUID();
        await deps.request(
          STOCK_APPLY_MUTATION,
          {
            input: {
              name: "available",
              reason: "correction",
              referenceDocumentUri: `gid://syncpilot/StockOp/${key}`,
              changes: [
                { delta: -1, changeFromQuantity: before.available, inventoryItemId: item, locationId: deps.location },
              ],
            },
            idempotencyKey: key,
          },
          { ...owner, inventory: true, lane: "stock" },
        );
      }
      const sold = await levelAt(deps, item, deps.location);
      const resend = await deps.request<SetAnswer>(
        PRODUCT_SET_MUTATION,
        {
          input: first.input,
          identifier: first.request.identifier,
          synchronous: true,
          variantsFirst: first.request.variantsFirst,
          mediaFirst: first.request.mediaFirst,
        },
        owner,
      );
      const after = await levelAt(deps, item, deps.location);
      // A second product claiming the same pair id, with no identifier: the definition must refuse it.
      const second = await deps.request<SetAnswer>(
        PRODUCT_SET_MUTATION,
        {
          input: { ...first.input, handle: `${String(first.input.handle)}-second` },
          identifier: null,
          synchronous: true,
          variantsFirst: 1,
          mediaFirst: 1,
        },
        owner,
      );
      if (second.productSet.product) created.push(second.productSet.product.id);
      const resent = resend.productSet.product;
      const sameIds =
        resent?.id === product.id &&
        resent?.variants.nodes[0]?.id === product.variants.nodes[0].id &&
        resent?.variants.nodes[0]?.inventoryItem?.id === item;
      const pass =
        marker === first.linkKey &&
        found.productByIdentifier?.id === product.id &&
        sameIds &&
        after?.available === sold?.available &&
        !second.productSet.product;
      const duplicated = deps.ask
        ? await deps.ask(
            `T7: in the admin, duplicate product ${product.id}, then paste the new product's GID (or press Enter to skip). `,
          )
        : "";
      let duplicateMarker: string | null | undefined;
      if (duplicated.trim()) {
        created.push(duplicated.trim());
        duplicateMarker =
          (
            await deps.request<{ product: { marker?: { value: string } | null } | null }>(
              NEW_PRODUCT_CLASSIFY_QUERY,
              { id: duplicated.trim() },
            )
          ).product?.marker?.value ?? null;
      }
      return {
        case: name,
        status: pass ? "PASS" : "FAIL",
        details: {
          marker,
          foundByPairId: found.productByIdentifier?.id ?? null,
          resendKeptIds: sameIds,
          resendUpdatedAt: { before: product.updatedAt ?? null, after: resent?.updatedAt ?? null },
          available: { beforeSale: before?.available ?? null, afterSale: sold?.available ?? null, afterResend: after?.available ?? null },
          resendErrors: resend.productSet.userErrors,
          secondCreate: {
            created: !!second.productSet.product,
            errors: second.productSet.userErrors,
          },
          adminDuplicateCopiesMarker:
            duplicateMarker === undefined ? "skipped" : duplicateMarker === first.linkKey,
        },
      };
    }
    case "T10": {
      // productSet's defaults: status, publishing, and the Default Title shape.
      const { answer } = await createLikeACopy(deps, { omitStatus: true });
      const product = answer.product;
      if (!product) return { case: name, status: "FAIL", details: { errors: answer.userErrors } };
      created.push(product.id);
      const publications = await deps.request<{
        product: { resourcePublicationsV2: { nodes: { publication: { id: string } }[] } } | null;
      }>(PRODUCT_PUBLICATIONS_QUERY, { id: product.id });
      const channels = await deps.request<{
        publications: { nodes: { id: string; autoPublish?: boolean | null }[] };
      }>(PUBLICATIONS_QUERY, { after: null });
      const titled = await deps.request<SetAnswer>(
        PRODUCT_SET_MUTATION,
        {
          input: {
            title: `SyncPilot default title ${deps.now().toISOString()}`,
            status: "DRAFT",
            productOptions: [{ name: "Title", position: 1, values: [{ name: "Default Title" }] }],
            variants: [
              { optionValues: [{ optionName: "Title", name: "Default Title" }], price: "1.00", inventoryItem: { tracked: false } },
            ],
          },
          identifier: null,
          synchronous: true,
          variantsFirst: 1,
          mediaFirst: 1,
        },
        owner,
      );
      if (titled.productSet.product) created.push(titled.productSet.product.id);
      const core = titled.productSet.product
        ? await deps.request<{ product: { hasOnlyDefaultVariant?: boolean; options?: unknown } | null }>(
            PRODUCT_CORE_QUERY,
            { id: titled.productSet.product.id },
          )
        : null;
      return {
        case: name,
        status: "RECORDED",
        details: {
          statusWhenOmitted: product.status ?? null,
          publishedTo: publications.product?.resourcePublicationsV2.nodes.map((n) => n.publication.id) ?? [],
          autoPublishChannels: channels.publications.nodes.filter((p) => p.autoPublish).map((p) => p.id),
          defaultTitle: {
            errors: titled.productSet.userErrors,
            hasOnlyDefaultVariant: core?.product?.hasOnlyDefaultVariant ?? null,
            options: core?.product?.options ?? null,
          },
        },
      };
    }
    case "T15": {
      // requestedQueryCost of each package 4 read and of the create at its page sizes.
      const { answer } = await createLikeACopy(deps);
      const product = answer.product;
      if (!product) return { case: name, status: "FAIL", details: { errors: answer.userErrors } };
      created.push(product.id);
      const reads: [string, string, Record<string, unknown>][] = [
        ["SyncPilotPreviewProducts", PREVIEW_PRODUCTS_QUERY, { after: null }],
        ["SyncPilotProductCore", PRODUCT_CORE_QUERY, { id: product.id }],
        ["SyncPilotProductVariants", PRODUCT_VARIANTS_QUERY, { id: product.id, first: 50, after: null }],
        ["SyncPilotProductMedia", PRODUCT_MEDIA_QUERY, { id: product.id, first: 50, after: null }],
        ["SyncPilotNewProductClassify", NEW_PRODUCT_CLASSIFY_QUERY, { id: product.id }],
        ["SyncPilotProductPublications", PRODUCT_PUBLICATIONS_QUERY, { id: product.id }],
        ["SyncPilotPublications", PUBLICATIONS_QUERY, { after: null }],
        ["SyncPilotSwitchOnLocations", SWITCH_ON_LOCATIONS_QUERY, { after: null }],
      ];
      const costs: Record<string, number | null> = {
        SyncPilotProductSet: deps.cost("SyncPilotProductSet"),
      };
      for (const [operation, document, variables] of reads) {
        await deps.request(document, variables);
        costs[operation] = deps.cost(operation);
      }
      // The asynchronous threshold: how long a synchronous create of 100 variants takes.
      const started = Date.now();
      const many = syntheticOrigin(`SyncPilot T15 ${deps.now().toISOString()}`, true);
      many.core.options![0].optionValues = Array.from({ length: 100 }, (_, i) => ({ name: `V${i}`, hasVariants: true }));
      many.variants = Array.from({ length: 100 }, (_, i) => ({
        ...many.variants[0],
        id: `gid://shopify/ProductVariant/${i}`,
        sku: null,
        position: i + 1,
        selectedOptions: [{ name: "Size", value: `V${i}` }],
      }));
      const big = buildCreate(many, randomUUID());
      const bigAnswer = await deps.request<SetAnswer>(
        PRODUCT_SET_MUTATION,
        {
          input: big.input,
          identifier: big.identifier,
          synchronous: true,
          variantsFirst: big.variantsFirst,
          mediaFirst: big.mediaFirst,
        },
        owner,
      );
      if (bigAnswer.productSet.product) created.push(bigAnswer.productSet.product.id);
      return {
        case: name,
        status: "RECORDED",
        details: {
          requestedQueryCost: costs,
          hundredVariants: {
            ms: Date.now() - started,
            cost: deps.cost("SyncPilotProductSet"),
            errors: bigAnswer.productSet.userErrors,
          },
        },
      };
    }
    case "T17": {
      // Kinds the copy excludes, and a product whose options are linked to metafields.
      if (!deps.ask)
        return { case: name, status: "SKIPPED", details: { reason: "needs a person; run without --no-prompts" } };
      const kinds = [
        "a product with over 250 variants",
        "a gift card",
        "a bundle (variants that require components)",
        "a combined listing parent",
        "a selling-plan-only product",
        "a product whose options are linked to metafields",
      ];
      const observed: Record<string, unknown>[] = [];
      for (const kind of kinds) {
        const gid = (await deps.ask(`T17: paste the GID of ${kind} in this store (or press Enter to skip). `)).trim();
        if (!gid) {
          observed.push({ kind, skipped: true });
          continue;
        }
        const core = await deps.request<{ product: Parameters<typeof excludedKind>[0] & { options?: { linkedMetafield?: unknown }[] } | null }>(
          PRODUCT_CORE_QUERY,
          { id: gid },
        );
        const product = core.product;
        observed.push({
          kind,
          gid,
          excludedAs: product ? excludedKind(product) : "GONE",
          linkedOptions: product?.options?.filter((o) => o.linkedMetafield).length ?? 0,
        });
        if (product && !excludedKind(product) && product.options?.some((o) => o.linkedMetafield)) {
          // Copied as plain options: send the copy's create of it, as a draft.
          const variants = await deps.request<{ product: { variants: { nodes: OriginRead["variants"] } } | null }>(
            PRODUCT_VARIANTS_QUERY,
            { id: gid, first: 50, after: null },
          );
          const read: OriginRead = {
            core: { ...(product as unknown as OriginRead["core"]), status: "DRAFT", handle: `spm-t17-${randomUUID().slice(0, 8)}` },
            variants: variants.product?.variants.nodes ?? [],
            media: [],
          };
          const copy = buildCreate(read, randomUUID());
          const answer = await deps.request<SetAnswer>(
            PRODUCT_SET_MUTATION,
            { input: copy.input, identifier: copy.identifier, synchronous: copy.synchronous, variantsFirst: copy.variantsFirst, mediaFirst: copy.mediaFirst },
            owner,
          );
          if (answer.productSet.product) created.push(answer.productSet.product.id);
          observed.push({ kind: "plain-option copy", created: !!answer.productSet.product, errors: answer.productSet.userErrors });
        }
      }
      return { case: name, status: "RECORDED", details: { observed } };
    }
  }
}
