import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseShopifyApps,
  ShopifyAppsError,
} from "../app/services/shopify-apps.server";

const KEY = Buffer.alloc(32, 7).toString("base64");
const FIRST = {
  clientId: "aaaa11-synthetic-first-client-id",
  clientSecret: "synthetic-first-app-secret",
  shops: ["first-a.myshopify.com", "first-b.myshopify.com"],
};
const SECOND = {
  clientId: "bbbb22-synthetic-second-client-id",
  clientSecret: "synthetic-second-app-secret",
  shops: ["second.myshopify.com"],
};
const SECRETS = [
  FIRST.clientSecret,
  SECOND.clientSecret,
  FIRST.clientId,
  SECOND.clientId,
  "a-secret-in-the-wrong-place",
];
const parse = (apps: unknown, env: Record<string, string | undefined> = {}) =>
  parseShopifyApps({
    SESSION_ENCRYPTION_KEY: KEY,
    SHOPIFY_APPS: typeof apps === "string" ? apps : JSON.stringify(apps),
    ...env,
  });
/** What the refusal says, checked to say nothing of what was configured. */
function refusal(apps: unknown, env: Record<string, string | undefined> = {}) {
  let thrown: unknown;
  try {
    parse(apps, env);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ShopifyAppsError);
  const { message, cause } = thrown as Error;
  expect(cause).toBeUndefined();
  for (const secret of SECRETS) expect(message).not.toContain(secret);
  return message;
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("one app for every store, without SHOPIFY_APPS", () => {
  it.each([undefined, "", "   "])(
    "serves every store with SHOPIFY_API_KEY and SHOPIFY_API_SECRET when it is %j",
    (setting) => {
      const configured = parseShopifyApps({
        SHOPIFY_APPS: setting,
        SHOPIFY_API_KEY: "synthetic-legacy-key",
        SHOPIFY_API_SECRET: "synthetic-legacy-secret",
      });
      const only = {
        apiKey: "synthetic-legacy-key",
        apiSecretKey: "synthetic-legacy-secret",
      };
      expect(configured.apps).toEqual([only]);
      expect(configured.only).toBe(configured.apps[0]);
      for (const shop of ["any.myshopify.com", "Other.MyShopify.com", ""])
        expect(configured.forShop(shop)).toBe(configured.only);
      expect(configured.served).toBeUndefined();
    },
  );

  it("passes on what it was given, missing values included, for the library to refuse as before", () => {
    expect(parseShopifyApps({}).apps).toEqual([
      { apiKey: undefined, apiSecretKey: "" },
    ]);
  });

  it("needs no encryption key, as before", () => {
    expect(() =>
      parseShopifyApps({ SHOPIFY_API_KEY: "k", SHOPIFY_API_SECRET: "s" }),
    ).not.toThrow();
  });
});

describe("one app for each store, with SHOPIFY_APPS", () => {
  it("is the only source: each store has its own app and any other store has none", () => {
    const configured = parse([FIRST, SECOND], {
      SHOPIFY_API_KEY: "synthetic-legacy-key",
      SHOPIFY_API_SECRET: "synthetic-legacy-secret",
    });
    const first = {
      apiKey: FIRST.clientId,
      apiSecretKey: FIRST.clientSecret,
    };
    const second = {
      apiKey: SECOND.clientId,
      apiSecretKey: SECOND.clientSecret,
    };
    expect(configured.apps).toEqual([first, second]);
    expect(configured.only).toBeUndefined();
    expect(configured.forShop("first-a.myshopify.com")).toEqual(first);
    expect(configured.forShop("first-b.myshopify.com")).toBe(
      configured.forShop("first-a.myshopify.com"),
    );
    expect(configured.forShop("second.myshopify.com")).toEqual(second);
    for (const other of [
      "third.myshopify.com",
      "first-a.example.com",
      "first-a",
      "",
    ])
      expect(configured.forShop(other)).toBeUndefined();
    expect(JSON.stringify(configured)).not.toContain("legacy");
  });

  it("reads every store domain as normalizeShop does, in the list and when asked", () => {
    const configured = parse([
      { ...SECOND, shops: [" Second.MyShopify.com "] },
    ]);
    expect(configured.forShop("second.myshopify.com")?.apiKey).toBe(
      SECOND.clientId,
    );
    expect(configured.forShop("SECOND.myshopify.com ")?.apiKey).toBe(
      SECOND.clientId,
    );
  });

  it("gives the log each store and the first six characters of its client ID, and nothing more", () => {
    const { served } = parse([FIRST, SECOND]);
    expect(served).toEqual([
      { clientId: "aaaa11", shops: FIRST.shops },
      { clientId: "bbbb22", shops: SECOND.shops },
    ]);
    for (const secret of SECRETS)
      expect(JSON.stringify(served)).not.toContain(secret);
  });

  it.each<[string, unknown, string]>([
    [
      "what is not JSON",
      '[{"clientId": "a-secret-in-the-wrong-place",',
      "is not valid JSON",
    ],
    ["what is not a list", { ...FIRST }, "must be a JSON array of apps"],
    ["an empty list", [], "lists no app"],
    [
      "an entry that is not an object",
      [FIRST, "second"],
      "entry 2 must hold clientId, clientSecret and shops, and nothing else",
    ],
    [
      "an entry with something else in it",
      [{ ...FIRST, secret: "a-secret-in-the-wrong-place" }],
      "entry 1 must hold clientId, clientSecret and shops, and nothing else",
    ],
    [
      "an entry without a client ID",
      [{ clientSecret: "s", shops: ["a.myshopify.com"] }],
      "entry 1 has no usable clientId",
    ],
    [
      "an entry without a secret",
      [FIRST, { clientId: "c", shops: ["b.myshopify.com"] }],
      "entry 2 has no usable clientSecret",
    ],
    [
      "an empty secret",
      [{ ...FIRST, clientSecret: "" }],
      "entry 1 has no usable clientSecret",
    ],
    [
      "a secret with a space in it",
      [{ ...FIRST, clientSecret: "a-secret-in-the-wrong-place " }],
      "entry 1 has no usable clientSecret",
    ],
    [
      "a client ID that is not text",
      [{ ...FIRST, clientId: 42 }],
      "entry 1 has no usable clientId",
    ],
    [
      "an entry without stores",
      [{ clientId: "c", clientSecret: "s" }],
      "entry 1 has no usable shops",
    ],
    [
      "an entry with no store",
      [{ ...FIRST, shops: [] }],
      "entry 1 lists no store",
    ],
    [
      "a store that is not text",
      [{ ...FIRST, shops: ["a.myshopify.com", 7] }],
      "entry 1, store 2 is not text",
    ],
    [
      "a store that is not a store domain",
      [{ ...FIRST, shops: ["a-secret-in-the-wrong-place"] }],
      "entry 1, store 1 is not a myshopify.com domain",
    ],
    [
      "a store with a scheme and a path",
      [SECOND, { ...FIRST, shops: ["https://first.myshopify.com/admin"] }],
      "entry 2, store 1 is not a myshopify.com domain",
    ],
    [
      "one store in two entries",
      [FIRST, { ...SECOND, shops: ["FIRST-B.myshopify.com"] }],
      "lists first-b.myshopify.com more than once",
    ],
    [
      "one store twice in one entry",
      [{ ...FIRST, shops: ["first-a.myshopify.com", "first-a.myshopify.com"] }],
      "lists first-a.myshopify.com more than once",
    ],
    [
      "one client ID in two entries",
      [FIRST, { ...SECOND, clientId: FIRST.clientId }],
      "entry 2 repeats the client ID of an earlier entry",
    ],
  ])("refuses %s, and says where without repeating it", (_, apps, expected) => {
    expect(refusal(apps)).toBe(`SHOPIFY_APPS ${expected}.`);
  });

  it.each([undefined, ""])(
    "refuses to start when SESSION_ENCRYPTION_KEY is %j, so cookies never fall back on one app's secret",
    (key) => {
      expect(refusal([FIRST], { SESSION_ENCRYPTION_KEY: key })).toBe(
        "SHOPIFY_APPS needs SESSION_ENCRYPTION_KEY, which signs the browser's cookies for every app.",
      );
    },
  );
});

describe("reading it once in a process", () => {
  it("logs which app serves each store by the start of its client ID, once, and no secret", async () => {
    vi.resetModules();
    vi.stubEnv("SESSION_ENCRYPTION_KEY", KEY);
    vi.stubEnv("SHOPIFY_APPS", JSON.stringify([FIRST, SECOND]));
    const { logger } = await import("../app/services/logger.server");
    const info = vi.spyOn(logger, "info");
    const { shopifyApps } = await import("../app/services/shopify-apps.server");
    expect(shopifyApps()).toBe(shopifyApps());
    expect(info).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).toContain("first-a.myshopify.com");
    expect(logged).toContain('"aaaa11"');
    expect(logged).toContain('"bbbb22"');
    for (const secret of SECRETS) expect(logged).not.toContain(secret);
  });

  it("logs nothing new with one app for every store", async () => {
    vi.resetModules();
    vi.stubEnv("SHOPIFY_APPS", "");
    const { logger } = await import("../app/services/logger.server");
    const info = vi.spyOn(logger, "info");
    const { shopifyApps } = await import("../app/services/shopify-apps.server");
    shopifyApps();
    expect(info).not.toHaveBeenCalled();
  });
});
