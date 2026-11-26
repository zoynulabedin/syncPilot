import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WRITE_GATES,
  carriesTracking,
  closedGate,
  graphqlOperations,
  requiredGates,
  writeGates,
  type Gate,
} from "../app/domain/write-gates";
import {
  shopifyRequest,
  type GraphQLExecutor,
} from "../app/services/shopify-client.server";
import { SyncError } from "../app/domain/sync";

const shop = "gates.myshopify.com";
const SWITCHES = {
  SYNC: "SYNC_WRITE_ENABLED",
  INVENTORY: "INVENTORY_WRITE_ENABLED",
  AUTOMATIC: "AUTOMATIC_SYNC_ENABLED",
  DELETE: "PRODUCT_DELETE_ENABLED",
} as const satisfies Record<Gate, string>;
const ok = () =>
  vi
    .fn<GraphQLExecutor>()
    .mockResolvedValue(
      new Response(JSON.stringify({ data: { done: true } }), { status: 200 }),
    );
const setSwitches = (on: Partial<Record<Gate, boolean>>) => {
  for (const [gate, name] of Object.entries(SWITCHES))
    vi.stubEnv(name, on[gate as Gate] ? "true" : "false");
};
const document = (name: string) =>
  `#graphql\n  mutation ${name}($input: String) { thing(input: $input) { id } }\n`;

/** Every mutation Appendix A names, read from the brief itself. */
const appendixMutations = () => {
  const brief = readFileSync("docs/design/WPAS-v2.md", "utf8");
  const appendix = brief.slice(brief.indexOf("## Appendix A"));
  return [...appendix.matchAll(/^mutation (SyncPilot[A-Za-z]+)\(/gm)].map(
    (match) => match[1],
  );
};

describe("the four write switches", () => {
  afterEach(() => vi.unstubAllEnvs());

  it('count only when exactly "true"', () => {
    expect(writeGates({})).toEqual({
      SYNC: false,
      INVENTORY: false,
      AUTOMATIC: false,
      DELETE: false,
    });
    expect(
      writeGates({
        SYNC_WRITE_ENABLED: "TRUE",
        INVENTORY_WRITE_ENABLED: "1",
        AUTOMATIC_SYNC_ENABLED: " true",
        PRODUCT_DELETE_ENABLED: "yes",
      }),
    ).toEqual({
      SYNC: false,
      INVENTORY: false,
      AUTOMATIC: false,
      DELETE: false,
    });
    expect(
      writeGates({
        SYNC_WRITE_ENABLED: "true",
        INVENTORY_WRITE_ENABLED: "true",
        AUTOMATIC_SYNC_ENABLED: "true",
        PRODUCT_DELETE_ENABLED: "true",
      }),
    ).toEqual({ SYNC: true, INVENTORY: true, AUTOMATIC: true, DELETE: true });
  });

  it("give every mutation in Appendix A, and the old path's three, an entry", () => {
    const named = appendixMutations();
    expect(named).toHaveLength(18);
    expect(Object.keys(WRITE_GATES).sort()).toEqual(
      [
        ...named,
        "SyncPilotProductUpdate",
        "SyncPilotVariantUpdate",
        "SyncPilotInventorySet",
      ].sort(),
    );
  });

  it("read the operations of a document as a parser would", () => {
    expect(graphqlOperations(document("SyncPilotStockApply"))).toEqual([
      { type: "mutation", name: "SyncPilotStockApply" },
    ]);
    expect(graphqlOperations("{ shop { id } }")).toEqual([{ type: "query" }]);
    expect(graphqlOperations("mutation { a }")).toEqual([{ type: "mutation" }]);
    expect(
      graphqlOperations(
        `# mutation Hidden { x }\nquery A($q: String = "mutation B { c }") { productVariants(query: $q) { nodes { id } } }`,
      ),
    ).toEqual([{ type: "query", name: "A" }]);
    expect(
      graphqlOperations("query A { a } mutation SyncPilotProductSet { b }"),
    ).toHaveLength(2);
    expect(
      graphqlOperations("fragment F on Product { id } query A { ...F }"),
    ).toEqual([{ type: "query", name: "A" }]);
  });

  it("need INVENTORY for a variant update or rewrite that carries tracked", () => {
    expect(carriesTracking({ variants: [{ id: "1", price: "2" }] })).toBe(
      false,
    );
    expect(
      carriesTracking({ variants: [{ inventoryItem: { tracked: false } }] }),
    ).toBe(true);
    for (const name of [
      "SyncPilotVariantsUpdate",
      "SyncPilotStructureRewrite",
    ]) {
      const gates = (variables: Record<string, unknown>) =>
        requiredGates(document(name), variables, { trigger: "owner" });
      expect(gates({ variants: [{ price: "1" }] })).toMatchObject({
        gates: expect.not.arrayContaining(["INVENTORY"]),
      });
      expect(
        gates({ input: { variants: [{ inventoryItem: { tracked: true } }] } }),
      ).toMatchObject({ gates: expect.arrayContaining(["INVENTORY"]) });
    }
    expect(
      closedGate(["SYNC", "DELETE"], {
        SYNC: true,
        INVENTORY: false,
        AUTOMATIC: false,
        DELETE: false,
      }),
    ).toBe("DELETE");
  });

  it.each(Object.keys(WRITE_GATES))(
    "refuse %s at shopifyRequest with each switch it needs off, before any call",
    async (name) => {
      const variables = { variants: [{ inventoryItem: { tracked: true } }] };
      const verdict = requiredGates(document(name), variables);
      if ("refused" in verdict || !verdict.write)
        throw new Error("not a write");
      expect(verdict.gates).toContain("SYNC");
      expect(verdict.gates).toContain("AUTOMATIC");
      for (const gate of verdict.gates) {
        setSwitches({
          SYNC: true,
          INVENTORY: true,
          AUTOMATIC: true,
          DELETE: true,
          [gate]: false,
        });
        const execute = ok();
        const refused = await shopifyRequest(shop, document(name), variables, {
          execute,
        }).catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(SyncError);
        expect(refused).toMatchObject({
          code: {
            SYNC: "WRITES_DISABLED",
            INVENTORY: "WRITES_DISABLED",
            AUTOMATIC: "AUTOMATIC_DISABLED",
            DELETE: "DELETES_DISABLED",
          }[gate],
          retryable: false,
        });
        expect(execute).not.toHaveBeenCalled();
      }
      setSwitches({
        SYNC: true,
        INVENTORY: true,
        AUTOMATIC: true,
        DELETE: true,
      });
      const execute = ok();
      await expect(
        shopifyRequest(shop, document(name), variables, { execute }),
      ).resolves.toEqual({ done: true });
      expect(execute).toHaveBeenCalledTimes(1);
    },
  );

  it("refuse a mutation called without options, as a write under trigger automatic", async () => {
    setSwitches({});
    const execute = ok();
    await expect(
      shopifyRequest(shop, document("SyncPilotProductFields"), {}, { execute }),
    ).rejects.toMatchObject({ code: "WRITES_DISABLED" });
    setSwitches({ SYNC: true });
    await expect(
      shopifyRequest(shop, document("SyncPilotProductFields"), {}, { execute }),
    ).rejects.toMatchObject({ code: "AUTOMATIC_DISABLED" });
    // An owner's action needs no AUTOMATIC.
    await expect(
      shopifyRequest(
        shop,
        document("SyncPilotProductFields"),
        {},
        {
          execute,
          trigger: "owner",
        },
      ),
    ).resolves.toEqual({ done: true });
  });

  it("never let caller options remove a gate the document needs", async () => {
    setSwitches({ SYNC: true, AUTOMATIC: true });
    const execute = ok();
    for (const options of [
      { write: false },
      { write: false, inventory: false },
      { inventory: false, trigger: "owner" as const },
    ])
      await expect(
        shopifyRequest(
          shop,
          document("SyncPilotStockApply"),
          {},
          {
            ...options,
            execute,
          },
        ),
      ).rejects.toMatchObject({ code: "WRITES_DISABLED" });
    setSwitches({ SYNC: true, INVENTORY: true, AUTOMATIC: true });
    await expect(
      shopifyRequest(
        shop,
        document("SyncPilotProductDelete"),
        {},
        {
          execute,
          trigger: "owner",
        },
      ),
    ).rejects.toMatchObject({ code: "DELETES_DISABLED" });
    expect(execute).not.toHaveBeenCalled();
    // An option can add one: a read the caller says writes stock needs INVENTORY.
    setSwitches({ SYNC: true, AUTOMATIC: true });
    await expect(
      shopifyRequest(
        shop,
        "query Plain { shop { id } }",
        {},
        {
          write: true,
          inventory: true,
          execute,
        },
      ),
    ).rejects.toMatchObject({ code: "WRITES_DISABLED" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuse a mutation it does not list, or one beside another operation, with every switch on", async () => {
    setSwitches({ SYNC: true, INVENTORY: true, AUTOMATIC: true, DELETE: true });
    const execute = ok();
    for (const unknown of [
      'mutation { productDelete(input: {id: "1"}) { deletedProductId } }',
      document("SomethingElse"),
      `query A { shop { id } } ${document("SyncPilotProductFields")}`,
    ])
      await expect(
        shopifyRequest(shop, unknown, {}, { execute, trigger: "owner" }),
      ).rejects.toMatchObject({ code: "UNKNOWN_MUTATION" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("treat a mutation's lost answer as uncertain even when the caller never said it writes", async () => {
    setSwitches({ SYNC: true, AUTOMATIC: true });
    const lost = vi
      .fn<GraphQLExecutor>()
      .mockRejectedValue(new Error("transport interrupted"));
    await expect(
      shopifyRequest(shop, document("SyncPilotTagsAdd"), {}, { execute: lost }),
    ).rejects.toMatchObject({ code: "UNKNOWN_OUTCOME", uncertain: true });
  });

  it("need no switch to read", async () => {
    setSwitches({});
    const execute = ok();
    await expect(
      shopifyRequest(
        shop,
        "query SyncPilotStockRead { nodes(ids: []) { id } }",
        {},
        {
          execute,
        },
      ),
    ).resolves.toEqual({ done: true });
  });
});
