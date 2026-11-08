import "@shopify/shopify-api/adapters/web-api";
import { ApiVersion, LogSeverity, shopifyApi } from "@shopify/shopify-api";
import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { parseShopifyApps } from "../app/services/shopify-apps.server";
import {
  parseShopifyTime,
  requireSignedShop,
  requireUninstallShop,
  verifyWebhook,
  type WebhookApps,
} from "../app/services/webhook-verification.server";

const secret = "test-secret";
const library = (apiSecretKey: string, apiKey = "test-key") =>
  shopifyApi({
    apiKey,
    apiSecretKey,
    apiVersion: ApiVersion.October26,
    hostName: "app.test",
    isEmbeddedApp: true,
    logger: { level: LogSeverity.Error },
  });
const api = library(secret);
/** As the server builds it: a secret no one has, for a store no app serves. */
const nobody = library(randomBytes(32).toString("base64url"), "no-app");
/** One app for every store, as a server without SHOPIFY_APPS has. */
const oneApp: WebhookApps = {
  forShop: () => api.webhooks,
  unserved: nobody.webhooks,
};
const shop = "verified.myshopify.com";
function delivery(
  body: string,
  headers: Record<string, string> = {},
  method = "POST",
) {
  return new Request("https://app.test/webhooks", {
    method,
    body,
    headers: {
      "X-Shopify-Hmac-Sha256": createHmac("sha256", secret)
        .update(body)
        .digest("base64"),
      "X-Shopify-Topic": "products/update",
      "X-Shopify-Shop-Domain": shop,
      "X-Shopify-API-Version": "2026-10",
      "X-Shopify-Webhook-Id": "delivery-1",
      ...headers,
    },
  });
}
const verify = (
  request: Request,
  topics = ["PRODUCTS_UPDATE"],
  apps = oneApp,
) => verifyWebhook(apps, request, topics);
const statusOf = (request: Request, topics?: string[], apps?: WebhookApps) =>
  verify(request, topics, apps).then(
    () => 200,
    (error: unknown) => (error as Response).status,
  );

describe("webhook verification", () => {
  it("returns the delivery in the library's form with its headers", async () => {
    const webhook = await verify(
      delivery('{"id":1}', {
        "X-Shopify-Shop-Domain": "VERIFIED.myshopify.com",
        "X-Shopify-Triggered-At": "2026-03-30T14:30:00.000000000Z",
        "X-Shopify-Event-Id": "event-1",
        "X-Shopify-Name": "catalog",
      }),
    );
    expect(webhook).toEqual({
      apiVersion: "2026-10",
      shop,
      topic: "PRODUCTS_UPDATE",
      webhookId: "delivery-1",
      name: "catalog",
      eventId: "event-1",
      triggeredAt: new Date("2026-03-30T14:30:00.000Z"),
      payload: { id: 1 },
    });
    // Nothing a route could use to reach stored tokens.
    expect(webhook).not.toHaveProperty("session");
    expect(webhook).not.toHaveProperty("admin");
  });

  it("verifies against the exact bytes the sender signed", async () => {
    const body = '{"title":"產品 — café"}';
    await expect(verify(delivery(body))).resolves.toMatchObject({
      payload: { title: "產品 — café" },
    });
  });

  it("uses the library's status codes for a wrong method, a bad signature and missing headers", async () => {
    expect(await statusOf(delivery("{}", {}, "PUT"))).toBe(405);
    expect(
      await statusOf(delivery("{}", { "X-Shopify-Hmac-Sha256": "forged" })),
    ).toBe(401);
    for (const name of [
      "X-Shopify-Topic",
      "X-Shopify-Shop-Domain",
      "X-Shopify-API-Version",
      "X-Shopify-Webhook-Id",
    ]) {
      const request = delivery("{}");
      request.headers.delete(name);
      expect(await statusOf(request)).toBe(400);
    }
    const unsigned = delivery("{}");
    unsigned.headers.delete("X-Shopify-Hmac-Sha256");
    expect(await statusOf(unsigned)).toBe(400);
    expect(await statusOf(delivery(""))).toBe(400);
  });

  it("checks the signature before anything else in the request can matter", async () => {
    const validate = vi.spyOn(api.webhooks, "validate");
    expect(
      await statusOf(
        delivery("not json", {
          "X-Shopify-Hmac-Sha256": "forged",
          "X-Shopify-Topic": "some/other_topic",
          "X-Shopify-Shop-Domain": "not a shop",
          "X-Shopify-Triggered-At": "yesterday",
        }),
      ),
    ).toBe(401);
    expect(validate).toHaveBeenCalledOnce();
    validate.mockRestore();
  });

  it("refuses signed deliveries for another route's topic, a bad shop, bad headers or a body that is not JSON", async () => {
    expect(await statusOf(delivery("{}"), ["APP_UNINSTALLED"])).toBe(400);
    expect(
      await statusOf(
        delivery("{}", { "X-Shopify-Shop-Domain": "shop.example.com" }),
      ),
    ).toBe(400);
    expect(
      await statusOf(delivery("{}", { "X-Shopify-Triggered-At": "yesterday" })),
    ).toBe(400);
    expect(
      await statusOf(
        delivery("{}", { "X-Shopify-Webhook-Id": "x".repeat(201) }),
      ),
    ).toBe(400);
    expect(
      await statusOf(delivery("{}", { "X-Shopify-Event-Id": "x".repeat(201) })),
    ).toBe(400);
    expect(await statusOf(delivery("not json"))).toBe(400);
  });

  it("refuses an Events delivery, which no subscription here produces", async () => {
    const body = "{}";
    const request = new Request("https://app.test/webhooks", {
      method: "POST",
      body,
      headers: {
        "Shopify-Hmac-Sha256": createHmac("sha256", secret)
          .update(body)
          .digest("base64"),
        "Shopify-Topic": "products/update",
        "Shopify-Shop-Domain": shop,
        "Shopify-Api-Version": "2026-10",
        "Shopify-Webhook-Id": "delivery-1",
      },
    });
    expect(await statusOf(request)).toBe(400);
  });

  it("accepts a missing delivery time, which only the destructive routes weigh", async () => {
    const webhook = await verify(delivery("{}"));
    expect(webhook.triggeredAt).toBeUndefined();
    expect(webhook.eventId).toBeUndefined();
  });
});

describe("one app for each store", () => {
  const FIRST = "first-store.myshopify.com";
  const SECOND = "second-store.myshopify.com";
  const UNKNOWN = "unknown-store.myshopify.com";
  const configured = parseShopifyApps({
    SESSION_ENCRYPTION_KEY: "synthetic",
    SHOPIFY_APPS: JSON.stringify([
      {
        clientId: "synthetic-first-key",
        clientSecret: "synthetic-first-secret",
        shops: [FIRST],
      },
      {
        clientId: "synthetic-second-key",
        clientSecret: "synthetic-second-secret",
        shops: [SECOND],
      },
    ]),
  });
  // Built as the server builds them: one instance for each app, chosen by store.
  const instances = new Map(
    configured.apps.map((app) => [app, library(app.apiSecretKey, app.apiKey!)]),
  );
  const perStore: WebhookApps = {
    forShop: (named) => {
      const app = configured.forShop(named);
      return app && instances.get(app)!.webhooks;
    },
    unserved: nobody.webhooks,
  };
  const signedBy = (
    appSecret: string,
    named: string,
    body = '{"id":1}',
    headers: Record<string, string> = {},
  ) =>
    delivery(body, {
      "X-Shopify-Hmac-Sha256": createHmac("sha256", appSecret)
        .update(body)
        .digest("base64"),
      "X-Shopify-Shop-Domain": named,
      ...headers,
    });
  const status = (request: Request) =>
    statusOf(request, ["PRODUCTS_UPDATE"], perStore);

  it("counts a signature only from the app that serves the store it names", async () => {
    expect(await status(signedBy("synthetic-first-secret", FIRST))).toBe(200);
    expect(await status(signedBy("synthetic-second-secret", SECOND))).toBe(200);
    expect(await status(signedBy("synthetic-second-secret", FIRST))).toBe(401);
    expect(await status(signedBy("synthetic-first-secret", SECOND))).toBe(401);
    const webhook = await verify(
      signedBy("synthetic-first-secret", "First-Store.MyShopify.com"),
      ["PRODUCTS_UPDATE"],
      perStore,
    );
    expect(webhook.shop).toBe(FIRST);
  });

  it("answers a store no app serves exactly as it answers a bad signature, so no route tells which stores exist", async () => {
    const asked = vi.spyOn(nobody.webhooks, "validate");
    const shapes: [string, (named: string) => Request][] = [
      [
        "signed by an app",
        (named) => signedBy("synthetic-first-secret", named),
      ],
      [
        "with a forged signature",
        (named) =>
          delivery("{}", {
            "X-Shopify-Shop-Domain": named,
            "X-Shopify-Hmac-Sha256": "forged",
          }),
      ],
      [
        "with no signature",
        (named) => {
          const request = delivery("{}", { "X-Shopify-Shop-Domain": named });
          request.headers.delete("X-Shopify-Hmac-Sha256");
          return request;
        },
      ],
      [
        "with no body",
        (named) => signedBy("synthetic-first-secret", named, ""),
      ],
      [
        "with a topic header missing",
        (named) => {
          const request = signedBy("synthetic-first-secret", named);
          request.headers.delete("X-Shopify-Topic");
          return request;
        },
      ],
    ];
    for (const [shape, request] of shapes) {
      // SECOND is served, by an app whose secret none of these requests has.
      const served = await status(request(SECOND));
      expect(await status(request(UNKNOWN)), shape).toBe(served);
      expect(await status(request("not a store")), shape).toBe(served);
      expect(served, shape).not.toBe(200);
    }
    expect(asked).toHaveBeenCalled();
    asked.mockRestore();
  });

  it("refuses a store no app serves even were its check to pass", async () => {
    const accepting: WebhookApps = {
      forShop: perStore.forShop,
      unserved: instances.get(configured.forShop(FIRST)!)!.webhooks,
    };
    expect(
      await statusOf(
        signedBy("synthetic-first-secret", UNKNOWN),
        ["PRODUCTS_UPDATE"],
        accepting,
      ),
    ).toBe(401);
  });

  it("acts on a delivery only for the store whose app its signature held under", async () => {
    // A library that reported a store other than the one its secret was chosen for.
    const first = instances.get(configured.forShop(FIRST)!)!.webhooks;
    const misreading: WebhookApps = {
      forShop: (named) =>
        named === FIRST
          ? {
              validate: async (params) => ({
                ...(await first.validate(params)),
                domain: SECOND,
              }),
            }
          : perStore.forShop(named),
      unserved: nobody.webhooks,
    };
    expect(
      await statusOf(
        signedBy("synthetic-first-secret", FIRST),
        ["PRODUCTS_UPDATE"],
        misreading,
      ),
    ).toBe(401);
  });

  it("with one app for every store, takes its signature for any store, as before", async () => {
    expect(
      await statusOf(
        delivery("{}", { "X-Shopify-Shop-Domain": "any-other.myshopify.com" }),
      ),
    ).toBe(200);
  });
});

describe("parsing Shopify's timestamps", () => {
  it.each([
    ["2026-03-30T14:30:00.000000000Z", "2026-03-30T14:30:00.000Z"],
    ["2025-07-10T16:15:47.000000Z", "2025-07-10T16:15:47.000Z"],
    ["2024-06-25T00:00:00.000Z", "2024-06-25T00:00:00.000Z"],
    ["2021-12-31T19:00:00-05:00", "2022-01-01T00:00:00.000Z"],
  ])("reads %s", (value, expected) => {
    expect(parseShopifyTime(value)?.toISOString()).toBe(expected);
  });
  it.each([
    "yesterday",
    "",
    "2026-13-45T14:30:00Z",
    "+275760-09-13T00:00:00.000Z",
    "1793862257",
    1793862257,
    null,
    undefined,
  ])("refuses %s", (value) => {
    expect(parseShopifyTime(value)).toBeUndefined();
  });
});

describe("proving the store from the signed body", () => {
  const webhook = (payload: unknown) => ({
    apiVersion: "2026-10",
    shop,
    topic: "APP_UNINSTALLED",
    webhookId: "delivery-1",
    payload,
  });
  it("accepts the same store in any case", () => {
    expect(() =>
      requireSignedShop(
        webhook({ myshopify_domain: "Verified.MyShopify.com" }),
        "myshopify_domain",
      ),
    ).not.toThrow();
    expect(() =>
      requireSignedShop(webhook({ shop_domain: shop }), "shop_domain"),
    ).not.toThrow();
  });
  it.each([
    [{ myshopify_domain: "other.myshopify.com" }],
    [{ myshopify_domain: null }],
    [{ myshopify_domain: 7 }],
    [{ shop_domain: shop }],
    [{}],
    [null],
    [[]],
    ["verified.myshopify.com"],
  ])("rejects %j", (payload) => {
    let thrown: unknown;
    try {
      requireSignedShop(webhook(payload), "myshopify_domain");
    } catch (error) {
      thrown = error;
    }
    expect((thrown as Response).status).toBe(400);
  });
  it("takes an uninstall body whose store field is present and null", () => {
    expect(() =>
      requireUninstallShop(webhook({ myshopify_domain: null })),
    ).not.toThrow();
  });
  it("takes an uninstall body naming this store in any case", () => {
    expect(() =>
      requireUninstallShop(
        webhook({ myshopify_domain: "Verified.MyShopify.com" }),
      ),
    ).not.toThrow();
  });
  it.each([
    [{ myshopify_domain: "other.myshopify.com" }],
    [{ myshopify_domain: "not a domain" }],
    [{ myshopify_domain: "" }],
    [{ myshopify_domain: 7 }],
    [{}],
    [{ id: 1 }],
    [{ shop_id: 1, shop_domain: "verified.myshopify.com" }],
    [null],
    [[]],
    ["verified.myshopify.com"],
  ])("still rejects an uninstall body of %j", (payload) => {
    let thrown: unknown;
    try {
      requireUninstallShop(webhook(payload));
    } catch (error) {
      thrown = error;
    }
    expect((thrown as Response).status).toBe(400);
  });
});
