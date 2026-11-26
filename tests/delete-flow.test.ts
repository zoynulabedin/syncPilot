import { describe, expect, it, vi } from "vitest";
import {
  ITEM_LEVELS_QUERY,
  PRODUCT_DELETE_MUTATION,
} from "../app/domain/product-operations";
import { requiredGates } from "../app/domain/write-gates";
import { caseT14 } from "../scripts/lib/contract-deletes";

vi.mock("../app/db.server", () => ({ default: {} }));
vi.mock("../app/services/shopify-client.server", () => ({
  shopifyRequest: vi.fn(),
}));
const flow = await import("../app/services/delete-flow.server");

const pair = { sourceShop: "a.myshopify.com", targetShop: "b.myshopify.com" };

describe("delete directions (section 9)", () => {
  it("name both shop domains and the origin, never side letters alone, and mark the one switch-on offers", () => {
    const directions = flow.deleteDirections(pair, {
      deleteAtoB: { by: "a.myshopify.com:1", at: "2026-11-26T00:00:00.000Z" },
      deleteBtoA: null,
      originSide: "A",
    });
    expect(directions).toEqual([
      {
        direction: "A_TO_B",
        from: "a.myshopify.com",
        to: "b.myshopify.com",
        statement:
          "Deleting a product in a.myshopify.com (the origin) deletes it in b.myshopify.com.",
        copyStore: true,
        approvedBy: "a.myshopify.com:1",
        approvedAt: "2026-11-26T00:00:00.000Z",
      },
      {
        direction: "B_TO_A",
        from: "b.myshopify.com",
        to: "a.myshopify.com",
        statement:
          "Deleting a product in b.myshopify.com deletes it in a.myshopify.com (the origin).",
        copyStore: false,
        approvedBy: null,
        approvedAt: null,
      },
    ]);
    expect(flow.switchOnDirection("A")).toBe("A_TO_B");
    expect(flow.switchOnDirection("B")).toBe("B_TO_A");
  });

  it("a delete seen on a side travels from it, and needs the switch and that direction's approval", () => {
    expect(flow.directionOf("B")).toBe("B_TO_A");
    const approved = { deleteAtoB: null, deleteBtoA: { by: "x", at: "y" } };
    const on = { SYNC: true, INVENTORY: true, AUTOMATIC: true, DELETE: true };
    expect(flow.deleteGatesOpen(approved, "B", on)).toBe(true);
    expect(flow.deleteGatesOpen(approved, "A", on)).toBe(false);
    expect(flow.deleteGatesOpen(approved, "B", { ...on, DELETE: false })).toBe(
      false,
    );
  });

  it("keep the grace between 5 minutes and 24 hours, never zero", () => {
    expect(flow.graceMinutesOf({ graceMinutes: 10 })).toBe(10);
    expect(flow.graceMinutesOf({ graceMinutes: 0 })).toBe(10);
    expect(flow.graceMinutesOf({ graceMinutes: 1 })).toBe(5);
    expect(flow.graceMinutesOf({ graceMinutes: 100_000 })).toBe(1440);
  });
});

describe("the delete operations", () => {
  it("send a delete only behind SYNC and the delete switch, and Automatic for an automatic one", () => {
    const variables = {
      input: { id: "gid://shopify/Product/1" },
      synchronous: true,
    };
    expect(
      requiredGates(PRODUCT_DELETE_MUTATION, variables, { trigger: "owner" }),
    ).toMatchObject({
      write: true,
      operation: "SyncPilotProductDelete",
      gates: expect.arrayContaining(["SYNC", "DELETE"]),
    });
    expect(
      requiredGates(PRODUCT_DELETE_MUTATION, variables, { trigger: "owner" }),
    ).not.toMatchObject({ gates: expect.arrayContaining(["AUTOMATIC"]) });
    expect(requiredGates(PRODUCT_DELETE_MUTATION, variables)).toMatchObject({
      gates: expect.arrayContaining(["SYNC", "DELETE", "AUTOMATIC"]),
    });
    expect(requiredGates(ITEM_LEVELS_QUERY, { id: "x" })).toEqual({
      write: false,
      gates: [],
    });
  });
});

describe("contract case T14, with the delete parts of T2 and T9", () => {
  it("deletes the test product, then records its deliveries, whether it is gone, and whether its images still load", async () => {
    const calls: string[] = [];
    let deleted = false;
    const request = (async (document: string) => {
      calls.push(/(query|mutation) (\w+)/.exec(document)![2]);
      if (document.includes("SyncPilotProductMedia"))
        return {
          product: {
            media: {
              nodes: [{ image: { url: "https://cdn.shopify.com/x.jpg" } }],
            },
          },
        };
      if (document.includes("SyncPilotProductDelete")) {
        deleted = true;
        return {
          productDelete: {
            deletedProductId: "gid://shopify/Product/1",
            userErrors: [],
          },
        };
      }
      return { nodes: [deleted ? null : { id: "gid://shopify/Product/1" }] };
    }) as never;
    const ask = vi.fn(async () => "");
    const result = await caseT14({
      request,
      productId: "gid://shopify/Product/1",
      items: ["gid://shopify/InventoryItem/1"],
      deliveries: async (_since, ids) => {
        expect(ids).toEqual([
          "gid://shopify/Product/1",
          "gid://shopify/InventoryItem/1",
        ]);
        return [
          { topic: "PRODUCTS_DELETE" },
          { topic: "INVENTORY_LEVELS_UPDATE" },
          { topic: "INVENTORY_LEVELS_UPDATE" },
        ];
      },
      ask,
      fetchStatus: async () => 404,
      wait: async () => undefined,
      now: () => new Date(),
    });
    expect(calls).toEqual([
      "SyncPilotProductMedia",
      "SyncPilotProductDelete",
      "SyncPilotProductExists",
    ]);
    expect(ask).toHaveBeenCalledOnce();
    expect(result).toEqual({
      deleted: true,
      gone: true,
      userErrors: [],
      openOrder: true,
      ownDeleteDelivered: true,
      byTopic: { PRODUCTS_DELETE: 1, INVENTORY_LEVELS_UPDATE: 2 },
      images: [{ url: "https://cdn.shopify.com/x.jpg", status: 404 }],
    });
  });
});
