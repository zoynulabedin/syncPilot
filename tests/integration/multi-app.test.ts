import { createHmac, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { Session } from "@shopify/shopify-api";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { createCookie } from "react-router";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// One app for each store, every one served by this server: the real routes, the real
// Shopify library and PostgreSQL. Only outbound fetch is replaced. It refuses anything
// that is not a synthetic Shopify call, and keeps which app's credentials and which
// store's token each call carried.
const stub = vi.hoisted(() => {
  const pool = (label: string) =>
    Array.from(
      { length: 40 },
      () => `${label}-${crypto.randomUUID().slice(0, 8)}.myshopify.com`,
    );
  const apps = {
    first: {
      clientId: "first1-synthetic-app-key",
      clientSecret: "synthetic-first-app-secret",
      shops: pool("first"),
    },
    second: {
      clientId: "secnd2-synthetic-app-key",
      clientSecret: "synthetic-second-app-secret",
      shops: pool("second"),
    },
  };
  const setting = JSON.stringify(Object.values(apps));
  process.env.SHOPIFY_APPS = setting;
  // Set as well, and never to be used while SHOPIFY_APPS is.
  process.env.SHOPIFY_API_KEY = "synthetic-legacy-key";
  process.env.SHOPIFY_API_SECRET = "synthetic-legacy-secret";
  process.env.SHOPIFY_APP_URL = "https://app.example.invalid";
  process.env.SCOPES =
    "read_products,write_products,read_inventory,write_inventory,read_locations";
  process.env.LOG_LEVEL = "silent";
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  /** Shopify's answer to each query the app sends, for the store asked. */
  const answer = (shop: string, init?: RequestInit) => {
    const { query = "" } = JSON.parse(String(init?.body ?? "{}")) as {
      query?: string;
    };
    const page = { hasNextPage: false, endCursor: null };
    const id = (type: string) => `gid://shopify/${type}/${shop.slice(0, 13)}`;
    if (query.includes("SyncPilotProducts"))
      return {
        products: {
          nodes: [
            {
              id: id("Product"),
              title: `Product of ${shop}`,
              status: "ACTIVE",
              handle: "product",
              descriptionHtml: "",
              vendor: "Synthetic",
              productType: "",
              tags: [],
              updatedAt: "2026-11-01T00:00:00Z",
              seo: { title: null, description: null },
            },
          ],
          pageInfo: page,
        },
      };
    if (query.includes("SyncPilotVariants"))
      return {
        productVariants: {
          nodes: [
            {
              id: id("ProductVariant"),
              sku: "SKU-1",
              barcode: null,
              price: "10.00",
              compareAtPrice: null,
              taxable: true,
              inventoryPolicy: "DENY",
              selectedOptions: [{ name: "Title", value: "Default Title" }],
              product: { id: id("Product") },
              inventoryItem: { id: id("InventoryItem"), tracked: true },
            },
          ],
          pageInfo: page,
        },
      };
    if (query.includes("SyncPilotLocations"))
      return {
        locations: {
          nodes: [{ id: id("Location"), name: "Main", isActive: true }],
          pageInfo: page,
        },
      };
    if (query.includes("SyncPilotInventoryLevels"))
      return {
        inventoryItem: {
          id: id("InventoryItem"),
          tracked: true,
          inventoryLevels: {
            nodes: [
              {
                location: { id: id("Location") },
                quantities: [{ name: "available", quantity: 5 }],
              },
            ],
            pageInfo: page,
          },
        },
      };
    return {
      shop: { id: id("Shop"), myshopifyDomain: shop, currencyCode: "USD" },
      currentAppInstallation: {
        accessScopes: (process.env.SCOPES ?? "")
          .split(",")
          .map((handle) => ({ handle })),
      },
    };
  };
  const state = {
    apps,
    setting,
    json,
    answer,
    grants: new Map<string, unknown>(),
    tokenRequests: [] as { shop: string; body: Record<string, string> }[],
    outbound: [] as { shop: string; path: string; token: string | null }[],
    refresh: (() => json({ error: "invalid_request" }, 401)) as (
      body: Record<string, string>,
      shop: string,
    ) => Response | Promise<Response>,
    graphql: ((shop: string, _token: string | null, init?: RequestInit) =>
      json({ data: answer(shop, init) })) as (
      shop: string,
      token: string | null,
      init?: RequestInit,
    ) => Response | Promise<Response>,
  };
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const target = new URL(String(url));
    if (!target.hostname.endsWith(".myshopify.com"))
      throw new Error(`Unexpected outbound request to ${target.origin}`);
    const token = new Headers(init?.headers).get("X-Shopify-Access-Token");
    state.outbound.push({
      shop: target.hostname,
      path: target.pathname,
      token,
    });
    if (target.pathname === "/admin/oauth/access_token") {
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      state.tokenRequests.push({ shop: target.hostname, body });
      if (body.refresh_token) return state.refresh(body, target.hostname);
      const grant = state.grants.get(body.code);
      return grant ? json(grant) : json({ error: "invalid_request" }, 400);
    }
    if (target.pathname.endsWith("/graphql.json"))
      return state.graphql(target.hostname, token, init);
    throw new Error(`Unexpected outbound request to ${target.origin}`);
  }) as typeof fetch;
  return state;
});

import prisma from "../../app/db.server";
import { storePath } from "../../app/domain/store-binding";
import {
  INSTALLATION_CHECK_QUERY,
  PRODUCT_UPDATE,
} from "../../app/domain/sync-operations";
import { logger } from "../../app/services/logger.server";
import { runWorkerOnce } from "../../app/services/sync-engine.server";
import { cookieSigningKey } from "../../app/services/token-crypto.server";

const ORIGIN = "https://app.example.invalid";
const ALL_SCOPES = process.env.SCOPES!;
const MINUTE = 60_000;
const LEGACY = ["synthetic-legacy-key", "synthetic-legacy-secret"];
const RETIRED_SECRET = "synthetic-retired-app-secret";
const BROWSER =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36";
const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
const UNSERVED =
  "SyncPilot is not set up for this store. Check the domain, or ask whoever runs SyncPilot for you to add the store.";

type Route = (args: LoaderFunctionArgs & ActionFunctionArgs) => unknown;
type Outcome = {
  status: number;
  location: string | null;
  setCookies: string[];
  data?: unknown;
  text: string;
};
/** Everything any answer here carried, for the test that looks for secrets in it. */
const answered: string[] = [];
/** What the HTTP layer would send: a returned or a thrown Response, or data(). */
async function run(route: Route, request: Request): Promise<Outcome> {
  let result: unknown;
  try {
    result = await route({
      request,
      params: {},
      context: {},
      url: new URL(request.url),
      pattern: new URL(request.url).pathname,
    } as unknown as LoaderFunctionArgs & ActionFunctionArgs);
  } catch (thrown) {
    if (!(thrown instanceof Response)) throw thrown;
    result = thrown;
  }
  let outcome: Outcome;
  if (result instanceof Response) {
    const text = await result.clone().text();
    outcome = {
      status: result.status,
      location: result.headers.get("Location"),
      setCookies: result.headers.getSetCookie(),
      data: (result.headers.get("Content-Type") ?? "").includes("json")
        ? JSON.parse(text)
        : text,
      text,
    };
  } else {
    const shaped = result as {
      type?: string;
      data?: unknown;
      init?: ResponseInit;
    };
    const data = shaped?.type === "DataWithResponseInit" ? shaped.data : result;
    outcome = {
      status:
        shaped?.type === "DataWithResponseInit"
          ? (shaped.init?.status ?? 200)
          : 200,
      location: null,
      setCookies: [],
      data,
      text: JSON.stringify(data ?? null),
    };
  }
  answered.push(outcome.location ?? "", outcome.text, ...outcome.setCookies);
  return outcome;
}

/** Keeps cookies the way a browser would, by name and path. */
class Browser {
  cookies = new Map<string, { name: string; value: string; path: string }>();
  absorb(lines: string[]) {
    for (const line of lines) {
      const [pair] = line.split(";");
      const equals = pair.indexOf("=");
      const name = pair.slice(0, equals).trim();
      const path = /;\s*path=([^;]*)/i.exec(line)?.[1] ?? "/";
      const key = `${name}|${path}`;
      if (/max-age=0|expires=thu, 01 jan 1970/i.test(line))
        this.cookies.delete(key);
      else
        this.cookies.set(key, {
          name,
          value: pair.slice(equals + 1).trim(),
          path,
        });
    }
  }
  request(path: string, init: RequestInit = {}) {
    const url = new URL(path, ORIGIN);
    const cookie = [...this.cookies.values()]
      .filter(
        ({ path: scope }) =>
          scope === "/" ||
          url.pathname === scope ||
          url.pathname.startsWith(`${scope}/`),
      )
      .map(({ name, value }) => `${name}=${value}`)
      .join("; ");
    const headers = new Headers(init.headers);
    headers.set("User-Agent", BROWSER);
    if (cookie) headers.set("Cookie", cookie);
    return new Request(url, { ...init, headers });
  }
  async visit(route: Route, path: string, init: RequestInit = {}) {
    const outcome = await run(route, this.request(path, init));
    this.absorb(outcome.setCookies);
    return outcome;
  }
  post(route: Route, path: string, body: string) {
    return this.visit(route, path, {
      method: "POST",
      headers: { ...FORM, Origin: ORIGIN },
      body,
    });
  }
}

type App = (typeof stub.apps)["first"];
const used = new Set<string>();
/** A store this test has to itself, served by the app named. */
const take = (app: keyof typeof stub.apps) => {
  const shop = stub.apps[app].shops.find((candidate) => !used.has(candidate));
  if (!shop) throw new Error("This test file has run out of stores");
  used.add(shop);
  return shop;
};
const stray = () => `stray-${randomUUID().slice(0, 8)}.myshopify.com`;
const appOf = (shop: string): App =>
  Object.values(stub.apps).find(({ shops }) => shops.includes(shop))!;
const otherApp = (shop: string): App =>
  Object.values(stub.apps).find(({ shops }) => !shops.includes(shop))!;
/** Every token Shopify has issued for a store in this file. */
const issued = new Map<string, Set<string>>();
const issue = (shop: string, token: string) =>
  issued.set(shop, (issued.get(shop) ?? new Set()).add(token));

const OWNER = { id: 101, account_owner: true };
const OTHER_OWNER = { id: 102, account_owner: true };
const offlineGrant = () => ({
  access_token: `shpat_${randomUUID().replaceAll("-", "")}`,
  scope: ALL_SCOPES,
  expires_in: 3600,
  refresh_token: `shprt_${randomUUID().replaceAll("-", "")}`,
  refresh_token_expires_in: 7_776_000,
});
const onlineGrant = (user: { id: number; account_owner: boolean }) => ({
  access_token: `shpua_${randomUUID().replaceAll("-", "")}`,
  scope: ALL_SCOPES,
  expires_in: 86_399,
  associated_user_scope: ALL_SCOPES,
  associated_user: {
    ...user,
    first_name: "Synthetic",
    last_name: "Person",
    email: "fixture@example.invalid",
    email_verified: true,
    locale: "en",
    collaborator: false,
  },
});
const now = () => String(Math.trunc(Date.now() / 1000));
/** Signs a query the way Shopify documents, with the secret of whichever app signs it. */
function signedQuery(params: Record<string, string>, secret: string) {
  const query = new URLSearchParams(
    Object.entries(params).sort(([a], [b]) => a.localeCompare(b)),
  );
  query.set(
    "hmac",
    createHmac("sha256", secret).update(query.toString()).digest("hex"),
  );
  return query;
}
/** Where Shopify sends the browser back, signed by the store's own app unless told otherwise. */
const callbackFor = (
  authorize: URL,
  code: string,
  secret = appOf(authorize.hostname).clientSecret,
) =>
  `/auth/callback?${signedQuery(
    {
      code,
      host: Buffer.from(`${authorize.hostname}/admin`).toString("base64url"),
      shop: authorize.hostname,
      state: authorize.searchParams.get("state") ?? "",
      timestamp: now(),
    },
    secret,
  )}`;
const authorizeUrl = (outcome: Outcome) => {
  expect(outcome.status).toBe(302);
  const url = new URL(outcome.location!);
  expect(url.pathname).toBe("/admin/oauth/authorize");
  return url;
};

let index: Route, login: Route, loginForm: Route, callback: Route;
let layout: Route, stores: Route, products: Route;
let shopify: typeof import("../../app/shopify.server");
let client: typeof import("../../app/services/shopify-client.server");
/** What the server logged as it started. */
let startupLog = "";
const webhookRoutes = import.meta.glob<{ action: Route }>(
  "../../app/routes/webhooks*.tsx",
);

/** Plays Shopify until it sends the browser back to the app for good. */
async function atShopify(browser: Browser, start: Outcome, user = OWNER) {
  const trips: URL[] = [];
  let step = start;
  while (step.location?.includes("/admin/oauth/authorize")) {
    const authorize = new URL(step.location);
    trips.push(authorize);
    const online = authorize.searchParams.get("grant_options[]") === "per-user";
    const code = `code-${randomUUID()}`;
    const grant = online ? onlineGrant(user) : offlineGrant();
    stub.grants.set(code, grant);
    issue(authorize.hostname, grant.access_token);
    step = await browser.visit(callback, callbackFor(authorize, code));
  }
  return { final: step, trips };
}
const startSignIn = (browser: Browser, shop: string) =>
  browser.post(
    loginForm,
    "/auth/login",
    new URLSearchParams({ shop }).toString(),
  );
async function signIn(shop: string, user = OWNER, browser = new Browser()) {
  const flow = await atShopify(browser, await startSignIn(browser, shop), user);
  expect(flow.final).toMatchObject({
    status: 302,
    location: storePath("/app", shop),
  });
  /** The worker's, which the next renewal must present. */
  const refreshToken = await offlineRefreshToken(shop);
  return { shop, browser, trips: flow.trips, refreshToken };
}
const offlineRefreshToken = async (shop: string) =>
  (await shopify.sessionStorage.loadSession(`offline_${shop}`))?.refreshToken;
const due = (shop: string) =>
  prisma.session.update({
    where: { id: `offline_${shop}` },
    data: { expires: new Date(Date.now() - MINUTE) },
  });
const refreshes = () =>
  stub.tokenRequests.filter(({ body }) => body.refresh_token);
const codes = () => stub.tokenRequests.filter(({ body }) => body.code);
const deliver = (
  route: Route,
  path: string,
  topic: string,
  shop: string,
  body: unknown,
  secret: string,
) => {
  const raw = JSON.stringify(body);
  return run(
    route,
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Shop-Domain": shop,
        "X-Shopify-Topic": topic,
        "X-Shopify-Webhook-Id": randomUUID(),
        "X-Shopify-API-Version": "2026-10",
        "X-Shopify-Triggered-At": new Date().toISOString(),
        "X-Shopify-Event-Id": randomUUID(),
        "X-Shopify-Hmac-Sha256": createHmac("sha256", secret)
          .update(raw)
          .digest("base64"),
      },
      body: raw,
    }),
  );
};
/**
 * Every webhook route, with a delivery of each topic it takes. A new route is covered
 * by adding it here, and the test below fails until it is.
 */
const WEBHOOKS: {
  file: string;
  path: string;
  topic: string;
  body: (shop: string) => unknown;
}[] = [
  {
    file: "webhooks.app.uninstalled.tsx",
    path: "/webhooks/app/uninstalled",
    topic: "app/uninstalled",
    body: (shop) => ({ id: 1, domain: shop, myshopify_domain: shop }),
  },
  {
    file: "webhooks.app.scopes_update.tsx",
    path: "/webhooks/app/scopes_update",
    topic: "app/scopes_update",
    body: () => ({
      id: 1,
      previous: [],
      current: ALL_SCOPES.split(","),
      updated_at: new Date().toISOString(),
    }),
  },
  ...["products/create", "products/update", "products/delete"].map((topic) => ({
    file: "webhooks.products.update.tsx",
    path: "/webhooks/products/update",
    topic,
    body: () => ({ id: 100 }),
  })),
  {
    file: "webhooks.inventory.levels.update.tsx",
    path: "/webhooks/inventory/levels/update",
    topic: "inventory_levels/update",
    body: () => ({ inventory_item_id: 200 }),
  },
  {
    file: "webhooks.inventory.items.update.tsx",
    path: "/webhooks/inventory/items/update",
    topic: "inventory_items/update",
    body: () => ({ id: 200, tracked: true }),
  },
  ...["customers/data_request", "customers/redact"].map((topic) => ({
    file: "webhooks.privacy.tsx",
    path: "/webhooks/privacy",
    topic,
    body: (shop: string) => ({
      shop_id: 1,
      shop_domain: shop,
      customer: { id: 10 },
    }),
  })),
  {
    file: "webhooks.privacy.tsx",
    path: "/webhooks/privacy",
    topic: "shop/redact",
    body: (shop) => ({ shop_id: 1, shop_domain: shop }),
  },
];
const webhookRoute = async (file: string) =>
  (await webhookRoutes[`../../app/routes/${file}`]()).action;
/**
 * A digest of each table, so "nothing was applied" is checked rather than assumed.
 * The limiter counts requests whatever becomes of them, and is about the app itself.
 */
async function databaseState() {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
  const digests: Record<string, string> = {};
  for (const { tablename } of tables) {
    if (["_prisma_migrations", "RequestRateLimit"].includes(tablename))
      continue;
    const [row] = await prisma.$queryRawUnsafe<{ digest: string | null }[]>(
      `SELECT md5(string_agg(t::text, ',' ORDER BY t::text)) AS digest FROM "${tablename}" t`,
    );
    digests[tablename] = row.digest ?? "";
  }
  return digests;
}
const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Waits for something another call is doing, rather than for a guess at how long. */
async function until(condition: () => unknown) {
  for (let tries = 0; tries < 1000; tries++) {
    if (await condition()) return;
    await pause(10);
  }
  throw new Error("What this test was waiting for never happened");
}
/** A call this test decides the moment of. */
function held<T>() {
  let release!: (value: T) => void;
  const answer = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { answer, release };
}
/** Whether anything holds this store's token lock right now. */
const lockIsFree = (shop: string) =>
  prisma.$transaction(
    async (tx) =>
      (
        await tx.$queryRaw<{ free: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtext(${`offline-token:${shop}`})) AS "free"`
      )[0].free,
  );
/** How many are queued behind a token operation in this database right now. */
const tokenLockWaiters = async () =>
  (
    await prisma.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS "waiting" FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
  )[0].waiting;
/** Another process in the middle of a token operation for this store. */
async function tokenLockHeldElsewhere(shop: string) {
  const got = held<void>();
  const finish = held<void>();
  const done = prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`offline-token:${shop}`}))::text`;
      got.release();
      await finish.answer;
    },
    { timeout: 25_000 },
  );
  await got.answer;
  return async () => {
    finish.release();
    await done;
  };
}
type TransactionWork = (tx: Prisma.TransactionClient) => Promise<unknown>;
/** The lock's wait made short, so a test need not sit through it. PostgreSQL still times out. */
function shortenLockWait(ms: number) {
  const real = prisma.$transaction.bind(prisma) as unknown as (
    work: TransactionWork,
    options?: object,
  ) => Promise<unknown>;
  vi.spyOn(prisma, "$transaction").mockImplementation(((
    work: TransactionWork,
    options?: object,
  ) =>
    real(
      (tx) =>
        work(
          new Proxy(tx, {
            get: (target, name) =>
              name === "$queryRaw"
                ? (sql: TemplateStringsArray, ...values: unknown[]) =>
                    target.$queryRaw(
                      sql,
                      ...(sql.join("").includes("lock_timeout")
                        ? [String(ms)]
                        : values),
                    )
                : Reflect.get(target, name),
          }),
        ),
      options,
    )) as never);
}
/** Everything a test here told Shopify with a store's app, checked to be that app. */
function expectOwnCredentials() {
  for (const { shop, body } of stub.tokenRequests) {
    expect(body.client_id, shop).toBe(appOf(shop).clientId);
    expect(body.client_secret, shop).toBe(appOf(shop).clientSecret);
  }
  for (const { shop, path, token } of stub.outbound)
    if (path.endsWith("/graphql.json"))
      expect(issued.get(shop)?.has(token ?? ""), `${shop} ${token}`).toBe(true);
}

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "one app for each store, with the real library and PostgreSQL",
  () => {
    beforeAll(async () => {
      // Loaded only with a database: it refuses to start without the encryption key.
      const starting = vi.spyOn(logger, "info");
      shopify = await import("../../app/shopify.server");
      startupLog = JSON.stringify(starting.mock.calls);
      starting.mockRestore();
      client = await import("../../app/services/shopify-client.server");
      ({ loader: index } =
        (await import("../../app/routes/_index/route")) as never);
      ({ loader: login, action: loginForm } =
        (await import("../../app/routes/auth.login/route")) as never);
      ({ loader: callback } =
        (await import("../../app/routes/auth.callback")) as never);
      ({ loader: layout } = (await import("../../app/routes/app")) as never);
      ({ action: stores } =
        (await import("../../app/routes/app.stores")) as never);
      ({ action: products } =
        (await import("../../app/routes/app.products")) as never);
    });
    beforeEach(() => {
      stub.outbound.length = 0;
      stub.tokenRequests.length = 0;
      stub.grants.clear();
      stub.refresh = () => stub.json({ error: "invalid_request" }, 401);
      stub.graphql = (shop, _token, init) =>
        stub.json({ data: stub.answer(shop, init) });
    });
    afterEach(() => vi.restoreAllMocks());
    afterAll(async () => {
      await prisma.$disconnect();
    });

    describe("signing in", () => {
      it("asks Shopify for each store with that store's own app, at the authorize step and the token step", async () => {
        const browser = new Browser();
        const first = await signIn(take("first"), OWNER, browser);
        const second = await signIn(take("second"), OTHER_OWNER, browser);
        for (const { shop, trips } of [first, second]) {
          // A person's token, then the worker's.
          expect(
            trips.map((url) => url.searchParams.get("grant_options[]")),
          ).toEqual(["per-user", ""]);
          for (const authorize of trips) {
            expect(authorize.hostname).toBe(shop);
            expect(authorize.searchParams.get("client_id")).toBe(
              appOf(shop).clientId,
            );
          }
        }
        expect(codes()).toHaveLength(4);
        expect(new Set(codes().map(({ shop }) => shop))).toEqual(
          new Set([first.shop, second.shop]),
        );
        expectOwnCredentials();
        expect(JSON.stringify(stub.tokenRequests)).not.toMatch(
          new RegExp(LEGACY.join("|")),
        );
        // Both are signed in, each through its own app, in one browser.
        for (const shop of [first.shop, second.shop])
          expect(
            await run(layout, browser.request(storePath("/app", shop))),
          ).toMatchObject({ status: 200, data: { shop } });
      });

      it.each(["first", "second"] as const)(
        "refuses a callback for a %s app store signed by any other app, and spends no code",
        async (app) => {
          const shop = take(app);
          const browser = new Browser();
          const authorize = authorizeUrl(await startSignIn(browser, shop));
          stub.grants.set("good", onlineGrant(OWNER));
          for (const secret of [
            otherApp(shop).clientSecret,
            RETIRED_SECRET,
            LEGACY[1],
          ]) {
            const refused = await browser.visit(
              callback,
              callbackFor(authorize, "good", secret),
            );
            expect(refused.status).toBe(400);
            expect(refused.location).toBeNull();
          }
          expect(stub.tokenRequests).toEqual([]);
          expect(await prisma.session.count({ where: { shop } })).toBe(0);
          // The same answer signed by this store's own app goes through.
          const accepted = await browser.visit(
            callback,
            callbackFor(authorize, "good"),
          );
          expect(accepted.status).toBe(302);
          expect(codes().map(({ body }) => body.client_id)).toEqual([
            appOf(shop).clientId,
          ]);
        },
      );

      it.each(["first", "second"] as const)(
        "believes a link from Shopify to a %s app store only with the signature of that store's own app",
        async (app) => {
          const shop = take(app);
          for (const secret of [
            otherApp(shop).clientSecret,
            RETIRED_SECRET,
            LEGACY[1],
          ]) {
            const refused = await new Browser().visit(
              index,
              `/?${signedQuery({ shop, timestamp: now() }, secret)}`,
            );
            expect(refused.status).toBe(400);
            expect(refused.data).toMatchObject({
              problem: expect.stringContaining("could not be verified"),
            });
          }
          const opened = await new Browser().visit(
            index,
            `/?${signedQuery({ shop, timestamp: now() }, appOf(shop).clientSecret)}`,
          );
          expect(authorizeUrl(opened).searchParams.get("client_id")).toBe(
            appOf(shop).clientId,
          );
          expect(stub.outbound).toEqual([]);
        },
      );
    });

    describe("a store no app here serves", () => {
      it("is refused at every way in, as a bad signature is, and nothing reaches Shopify", async () => {
        const shop = stray();
        const served = take("first");
        const browser = new Browser();
        // The form and a link both say so, and start nothing.
        const typed = await startSignIn(browser, shop);
        expect(typed).toMatchObject({
          status: 200,
          location: null,
          setCookies: [],
        });
        expect(JSON.stringify(typed.data)).toContain(UNSERVED);
        const linked = await browser.visit(login, `/auth/login?shop=${shop}`);
        expect(linked.setCookies).toEqual([]);
        expect(JSON.stringify(linked.data)).toContain(UNSERVED);
        // A link from Shopify and a callback are answered as forgeries for a served
        // store are, even signed by an app that is configured here.
        const link = (store: string, secret: string) =>
          new Browser().visit(
            index,
            `/?${signedQuery({ shop: store, timestamp: now() }, secret)}`,
          );
        const refusedLink = await link(shop, stub.apps.first.clientSecret);
        expect(refusedLink.status).toBe(400);
        expect(refusedLink).toEqual(await link(served, RETIRED_SECRET));
        const backFromShopify = (store: string) =>
          new Browser().visit(
            callback,
            `/auth/callback?${signedQuery(
              { code: "any", shop: store, state: "any", timestamp: now() },
              stub.apps.first.clientSecret,
            )}`,
          );
        const refusedCallback = await backFromShopify(shop);
        expect(refusedCallback.status).toBe(400);
        expect(refusedCallback).toEqual(await backFromShopify(served));
        // Pages go to sign in, which says so, and actions are refused.
        const page = await browser.visit(layout, storePath("/app", shop));
        expect(page.status).toBe(302);
        expect(new URL(page.location!, ORIGIN).pathname).toBe("/auth/login");
        const action = await browser.post(
          stores,
          storePath("/app/stores", shop),
          "intent=verify",
        );
        expect(action).toMatchObject({
          status: 401,
          data: { signIn: true, shop },
        });
        expect(stub.outbound).toEqual([]);
      });

      it("taken out of the list, keeps its rows and none of them works: its sign-in, a sign-in it began, and the worker's token", async () => {
        const shop = stray();
        // What a store served before the list changed would have left behind.
        await prisma.shopConnection.create({ data: { shopDomain: shop } });
        const person = new Session({
          id: randomUUID(),
          shop,
          state: "",
          isOnline: true,
          accessToken: `shpua_${randomUUID().replaceAll("-", "")}`,
          scope: ALL_SCOPES,
          expires: new Date(Date.now() + 60 * MINUTE),
          onlineAccessInfo: {
            associated_user: { id: 101, account_owner: true },
          } as never,
        });
        await shopify.sessionStorage.storeSession(person);
        await shopify.sessionStorage.storeSession(
          new Session({
            id: `offline_${shop}`,
            shop,
            state: "",
            isOnline: false,
            accessToken: `shpat_${randomUUID().replaceAll("-", "")}`,
            scope: ALL_SCOPES,
            expires: new Date(Date.now() + 60 * MINUTE),
            refreshToken: `shprt_${randomUUID().replaceAll("-", "")}`,
          }),
        );
        const signed = (name: string, value: unknown, path = "/") =>
          createCookie(name, { secrets: [cookieSigningKey()!], path })
            .serialize(value)
            .then((line) => line.split(";")[0]);
        const cookies = [
          await signed(`syncpilot_session.${shop}`, person.id),
          await signed(
            `syncpilot_sign_in.${shop}`,
            { shop, returnTo: "/app", step: "online" },
            "/auth/callback",
          ),
        ].join("; ");
        const page = await run(
          layout,
          new Request(`${ORIGIN}${storePath("/app", shop)}`, {
            headers: { Cookie: cookies, "User-Agent": BROWSER },
          }),
        );
        expect(page.status).toBe(302);
        expect(new URL(page.location!, ORIGIN).pathname).toBe("/auth/login");
        const action = await run(
          stores,
          new Request(`${ORIGIN}${storePath("/app/stores", shop)}`, {
            method: "POST",
            headers: { ...FORM, Origin: ORIGIN, Cookie: cookies },
            body: "intent=verify",
          }),
        );
        expect(action).toMatchObject({
          status: 401,
          data: { signIn: true, shop },
        });
        const finished = await run(
          callback,
          new Request(
            `${ORIGIN}/auth/callback?${signedQuery(
              { code: "any", shop, state: "any", timestamp: now() },
              stub.apps.first.clientSecret,
            )}`,
            { headers: { Cookie: cookies, "User-Agent": BROWSER } },
          ),
        );
        expect(finished.status).toBe(400);
        expect(finished.data).toEqual({
          problem: expect.stringContaining("could not be verified"),
        });
        await expect(client.offlineExecutor(shop)).rejects.toMatchObject({
          code: "CONFIGURATION_ERROR",
        });
        expect(stub.outbound).toEqual([]);
        expect(await prisma.session.count({ where: { shop } })).toBe(2);
      });

      it("has a classified error in the worker before anything is sent, even with a row that says it is installed", async () => {
        const shop = stray();
        await prisma.shopConnection.create({ data: { shopDomain: shop } });
        await expect(
          client.shopifyRequest(shop, INSTALLATION_CHECK_QUERY),
        ).rejects.toMatchObject({
          code: "CONFIGURATION_ERROR",
          retryable: false,
          message: expect.stringContaining("SHOPIFY_APPS"),
        });
        const job = await prisma.syncJob.create({
          data: {
            workspaceId: "",
            policyId: "",
            sourceShop: shop,
            targetShop: shop,
            operation: "CATALOG_IMPORT",
            payload: {
              snapshotId: (
                await prisma.catalogSnapshot.create({
                  data: { shopDomain: shop, status: "QUEUED" },
                })
              ).id,
            },
            availableAt: new Date(0),
          },
        });
        await runWorkerOnce("worker:multi-app");
        expect(
          await prisma.syncJob.findUniqueOrThrow({ where: { id: job.id } }),
        ).toMatchObject({
          status: "DEAD_LETTER",
          lastError: expect.stringContaining("CONFIGURATION_ERROR"),
        });
        expect(stub.outbound).toEqual([]);
      });
    });

    describe("webhooks", () => {
      it("the routes here are every webhook route there is", () => {
        expect(
          new Set(
            Object.keys(webhookRoutes).map((file) => file.split("/").at(-1)),
          ),
        ).toEqual(new Set(WEBHOOKS.map(({ file }) => file)));
      });

      it.each(WEBHOOKS.map((webhook) => [webhook.topic, webhook] as const))(
        "%s signed by any app but the store's own is refused with 401, and changes nothing",
        async (_, { file, path, topic, body }) => {
          const route = await webhookRoute(file);
          const shop = take("first");
          await signIn(shop);
          const before = await databaseState();
          stub.outbound.length = 0;
          for (const [store, secret] of [
            [shop, otherApp(shop).clientSecret],
            [shop, RETIRED_SECRET],
            [shop, LEGACY[1]],
            // A store no app serves, signed by an app that is configured.
            [stray(), stub.apps.first.clientSecret],
          ]) {
            const refused = await deliver(
              route,
              path,
              topic,
              store,
              body(store),
              secret,
            );
            expect(refused.status, `${store} ${secret}`).toBe(401);
            expect(refused.text).toBe("");
          }
          expect(await databaseState()).toEqual(before);
          expect(stub.outbound).toEqual([]);
          // Signed by the store's own app, it is taken.
          expect(
            (
              await deliver(
                route,
                path,
                topic,
                shop,
                body(shop),
                appOf(shop).clientSecret,
              )
            ).status,
          ).toBe(200);
        },
      );
    });

    describe("a delivery from a store's former app", () => {
      const removal: [string, string, string, (shop: string) => unknown][] = [
        [
          "webhooks.app.uninstalled.tsx",
          "/webhooks/app/uninstalled",
          "app/uninstalled",
          (shop) => ({ id: 1, domain: shop, myshopify_domain: shop }),
        ],
        [
          "webhooks.privacy.tsx",
          "/webhooks/privacy",
          "shop/redact",
          (shop) => ({ shop_id: 1, shop_domain: shop }),
        ],
      ];

      it.each(removal)(
        "through %s does not touch the sessions of the app the store has now",
        async (file, path, topic, body) => {
          const route = await webhookRoute(file);
          const { shop } = await signIn(take("second"));
          const sessions = await prisma.session.findMany({
            where: { shop },
            orderBy: { id: "asc" },
          });
          expect(sessions).toHaveLength(2);
          // The app it was on before, which still serves other stores here, and one gone.
          for (const former of [otherApp(shop).clientSecret, RETIRED_SECRET])
            expect(
              (await deliver(route, path, topic, shop, body(shop), former))
                .status,
            ).toBe(401);
          expect(
            await prisma.session.findMany({
              where: { shop },
              orderBy: { id: "asc" },
            }),
          ).toEqual(sessions);
          expect(
            await prisma.privacyRequest.count({ where: { shopDomain: shop } }),
          ).toBe(0);
          expect(
            await prisma.shopConnection.findUniqueOrThrow({
              where: { shopDomain: shop },
            }),
          ).toMatchObject({ status: "CONNECTED", uninstalledAt: null });
        },
      );

      it("while the store's own app's uninstall ends them", async () => {
        const route = await webhookRoute("webhooks.app.uninstalled.tsx");
        const { shop } = await signIn(take("second"));
        await prisma.shopConnection.update({
          where: { shopDomain: shop },
          data: {
            installedAt: new Date(Date.now() - 48 * 60 * MINUTE),
            lastSeenAt: new Date(Date.now() - 24 * 60 * MINUTE),
          },
        });
        expect(
          (
            await deliver(
              route,
              "/webhooks/app/uninstalled",
              "app/uninstalled",
              shop,
              { id: 1, domain: shop, myshopify_domain: shop },
              appOf(shop).clientSecret,
            )
          ).status,
        ).toBe(200);
        expect(await prisma.session.count({ where: { shop } })).toBe(0);
      });
    });

    // A store moved here to another app before its old one was uninstalled: that app's
    // uninstall is then refused, as above, and its token stays. The row names no app,
    // so only Shopify's answer to renewing it can say it is not this app's.
    describe("a token a store's former app left behind", () => {
      /** The former app's offline token for a store, due for renewal. */
      async function leftBehind(shop: string) {
        const former = offlineGrant();
        await shopify.sessionStorage.storeSession(
          new Session({
            id: `offline_${shop}`,
            shop,
            state: "",
            isOnline: false,
            accessToken: former.access_token,
            scope: ALL_SCOPES,
            expires: new Date(Date.now() - MINUTE),
            refreshToken: former.refresh_token,
          }),
        );
        return former;
      }
      /** Shopify refusing to renew that token for this app, which it was not issued to. */
      const refuseRenewing = (refreshToken: string, status: number) => {
        stub.refresh = (body) =>
          stub.json(
            { error: "invalid_request" },
            body.refresh_token === refreshToken ? status : 401,
          );
      };
      /** Reads as the worker does: with the store's own app's latest token only. */
      async function readsWithOwnToken(shop: string) {
        const execute = await client.offlineExecutor(shop);
        await execute(INSTALLATION_CHECK_QUERY, {});
        expect(stub.outbound.at(-1)).toEqual({
          shop,
          path: "/admin/api/2026-10/graphql.json",
          token: (await shopify.sessionStorage.loadSession(`offline_${shop}`))
            ?.accessToken,
        });
        // The former app's tokens were never issued here, so none of them was used.
        expectOwnCredentials();
      }

      it("goes at the next sign-in when Shopify refuses to renew it with a 401, as it documents for any token it will not renew", async () => {
        const { shop } = await signIn(take("second"));
        const former = await leftBehind(shop);
        refuseRenewing(former.refresh_token, 401);
        const again = await signIn(shop, OWNER, new Browser());
        // Asked once, with the app that serves the store now and not the former one.
        expect(refreshes()).toEqual([
          {
            shop,
            body: expect.objectContaining({
              client_id: appOf(shop).clientId,
              client_secret: appOf(shop).clientSecret,
              refresh_token: former.refresh_token,
            }),
          },
        ]);
        // A person's token, then an offline one, both from the store's own app.
        expect(
          again.trips.map((url) => [
            url.searchParams.get("client_id"),
            url.searchParams.get("grant_options[]"),
          ]),
        ).toEqual([
          [appOf(shop).clientId, "per-user"],
          [appOf(shop).clientId, ""],
        ]);
        expect(again.refreshToken).not.toBe(former.refresh_token);
        await readsWithOwnToken(shop);
      });

      it.each([400, 403])(
        "stays when Shopify refuses to renew it with a %i instead, until the store's session rows are deleted, and the sign-in after that brings the store's own app's",
        async (status) => {
          const { shop } = await signIn(take("second"));
          const former = await leftBehind(shop);
          refuseRenewing(former.refresh_token, status);
          // Read as a refusal of this app's own request, which no new grant would mend.
          const browser = new Browser();
          const stuck = await signIn(shop, OWNER, browser);
          expect(stuck.trips).toHaveLength(1);
          expect(stuck.refreshToken).toBe(former.refresh_token);
          await expect(client.offlineExecutor(shop)).rejects.toMatchObject({
            code: "CONFIGURATION_ERROR",
            retryable: false,
          });
          // The runbook's statement for this, as the owner runs it.
          await prisma.$executeRaw`DELETE FROM "Session" WHERE shop = ${shop}`;
          const again = await signIn(shop, OWNER, browser);
          expect(
            again.trips.map((url) => url.searchParams.get("client_id")),
          ).toEqual([appOf(shop).clientId, appOf(shop).clientId]);
          expect(again.refreshToken).not.toBe(former.refresh_token);
          await readsWithOwnToken(shop);
        },
      );
    });

    describe("the worker", () => {
      it("renews each store's token with that store's own app, inside that store's lock, then reads with that store's token", async () => {
        const first = await signIn(take("first"));
        const second = await signIn(take("second"));
        const stores = [first, second];
        for (const { shop } of stores) await due(shop);
        stub.tokenRequests.length = 0;
        const rotated = new Map(
          stores.map(({ shop }) => [shop, offlineGrant()]),
        );
        const answers = new Map(
          stores.map(({ shop }) => [shop, held<Response>()]),
        );
        stub.refresh = (_, shop) => answers.get(shop)!.answer;
        const executors = Promise.all(
          stores.map(({ shop }) => client.offlineExecutor(shop)),
        );
        await until(() => refreshes().length === 2);
        for (const { shop, refreshToken } of stores) {
          // Sent while the store's own lock is held, which nothing else can take now.
          expect(await lockIsFree(shop)).toBe(false);
          expect(
            refreshes().find((request) => request.shop === shop)?.body,
          ).toMatchObject({
            client_id: appOf(shop).clientId,
            client_secret: appOf(shop).clientSecret,
            grant_type: "refresh_token",
            refresh_token: refreshToken,
          });
        }
        for (const { shop } of stores) {
          issue(shop, rotated.get(shop)!.access_token);
          answers.get(shop)!.release(stub.json(rotated.get(shop)));
        }
        const [forFirst, forSecond] = await executors;
        stub.outbound.length = 0;
        await forFirst(INSTALLATION_CHECK_QUERY, {});
        await forSecond(INSTALLATION_CHECK_QUERY, {});
        expect(stub.outbound).toEqual(
          stores.map(({ shop }) => ({
            shop,
            path: "/admin/api/2026-10/graphql.json",
            token: rotated.get(shop)!.access_token,
          })),
        );
        for (const { shop } of stores) {
          expect(await lockIsFree(shop)).toBe(true);
          expect(await offlineRefreshToken(shop)).toBe(
            rotated.get(shop)!.refresh_token,
          );
        }
        expectOwnCredentials();
      });

      it("renews a store's token once for two calls at once, through its own app", async () => {
        const { shop } = await signIn(take("second"));
        await due(shop);
        const rotated = offlineGrant();
        issue(shop, rotated.access_token);
        const answer = held<Response>();
        stub.refresh = () => answer.answer;
        const both = Promise.all([
          client.offlineExecutor(shop),
          client.offlineExecutor(shop),
        ]);
        await until(() => refreshes().length);
        // The second call in this process shares the first's refresh, not its lock.
        expect(await tokenLockWaiters()).toBe(0);
        expect(refreshes()).toHaveLength(1);
        answer.release(stub.json(rotated));
        for (const execute of await both) {
          await execute(INSTALLATION_CHECK_QUERY, {});
          expect(stub.outbound.at(-1)?.token).toBe(rotated.access_token);
        }
        expect(refreshes()).toHaveLength(1);
        expectOwnCredentials();
      });

      it.each<[number, string, boolean]>([
        [401, "AUTH_FAILURE", false],
        [503, "NETWORK_TIMEOUT", true],
        [429, "NETWORK_TIMEOUT", true],
        [400, "CONFIGURATION_ERROR", false],
        [403, "CONFIGURATION_ERROR", false],
      ])(
        "reads a %i to a renewal sent with the store's own app as %s",
        async (status, code, retryable) => {
          const { shop } = await signIn(take("first"));
          await due(shop);
          stub.refresh = () => stub.json({ error: "refused" }, status);
          await expect(client.offlineExecutor(shop)).rejects.toMatchObject({
            code,
            retryable,
          });
          expect(refreshes()).toHaveLength(1);
          expectOwnCredentials();
        },
      );

      it("a sign-in whose repair cannot get its store's lock spends no code and says so, and the next goes through with the store's own app", async () => {
        const { shop } = await signIn(take("first"));
        const browser = new Browser();
        stub.graphql = () => stub.json({ errors: "Invalid token" }, 401);
        const started = await startSignIn(browser, shop);
        stub.grants.set("person", onlineGrant(OWNER));
        const repair = await browser.visit(
          callback,
          callbackFor(authorizeUrl(started), "person"),
        );
        stub.graphql = (store, _token, init) =>
          stub.json({ data: stub.answer(store, init) });
        const authorize = authorizeUrl(repair);
        expect(authorize.searchParams.get("grant_options[]")).toBe("");
        expect(authorize.searchParams.get("client_id")).toBe(
          appOf(shop).clientId,
        );
        stub.tokenRequests.length = 0;
        const release = await tokenLockHeldElsewhere(shop);
        try {
          shortenLockWait(50);
          stub.grants.set("repair", offlineGrant());
          const told = await browser.visit(
            callback,
            callbackFor(authorize, "repair"),
          );
          expect(told.status).toBe(503);
          expect(told.data).toEqual({
            problem: expect.stringContaining("Sign in again"),
          });
          expect(codes()).toEqual([]);
        } finally {
          await release();
        }
        vi.restoreAllMocks();
        stub.graphql = () => stub.json({ errors: "Invalid token" }, 401);
        const again = await atShopify(
          browser,
          await startSignIn(browser, shop),
        );
        expect(
          again.trips.map((url) => url.searchParams.get("client_id")),
        ).toEqual([appOf(shop).clientId, appOf(shop).clientId]);
        expect(codes()).toHaveLength(2);
        expectOwnCredentials();
      });
    });

    describe("end to end, with the write switches off", () => {
      it("pairs two stores on different apps, verifies and imports both, and every request to each store carries that store's own token", async () => {
        expect(process.env.SYNC_WRITE_ENABLED).toBe("false");
        expect(process.env.INVENTORY_WRITE_ENABLED).toBe("false");
        const browser = new Browser();
        const { shop: a } = await signIn(take("first"), OWNER, browser);
        const { shop: b } = await signIn(take("second"), OTHER_OWNER, browser);
        const post = (shop: string, page: string, body: string) =>
          run(
            page === "/app/products" ? products : stores,
            browser.request(storePath(page, shop), {
              method: "POST",
              headers: { ...FORM, Origin: ORIGIN },
              body,
            }),
          );
        // Each owner approves in their own store's tab.
        const created = await post(
          a,
          "/app/stores",
          new URLSearchParams({
            intent: "initiate",
            destinationShop: b,
            organizationConfirmed: "on",
          }).toString(),
        );
        const { requestId, challenge } = created.data as {
          requestId: string;
          challenge: string;
        };
        expect(
          (
            await post(
              b,
              "/app/stores",
              new URLSearchParams({
                intent: "accept",
                requestId,
                challenge,
                organizationConfirmed: "on",
              }).toString(),
            )
          ).status,
        ).toBe(200);
        expect(
          (await post(a, "/app/stores", `intent=confirm&id=${requestId}`))
            .status,
        ).toBe(200);
        const [first, second] = await Promise.all(
          [a, b].map((shopDomain) =>
            prisma.shopConnection.findUniqueOrThrow({ where: { shopDomain } }),
          ),
        );
        expect(first.workspaceId).not.toBeNull();
        expect(second.workspaceId).toBe(first.workspaceId);
        // What both owners attested, with nothing said of an organization they share.
        expect(
          (
            await prisma.auditEvent.findFirstOrThrow({
              where: { action: "PAIRING_VERIFIED", resourceId: requestId },
            })
          ).details,
        ).toEqual({
          sourceShop: a,
          targetShop: b,
          eligibility: "ATTESTED_BY_BOTH_OWNERS",
        });
        // Reads of both stores, asked for from one store's tab.
        for (const shop of [a, b]) {
          expect(
            await post(a, "/app/stores", `intent=verify&id=${shop}`),
          ).toMatchObject({
            status: 200,
            data: { success: expect.stringContaining("confirmed") },
          });
          expect(
            (await post(a, "/app/products", `intent=import&store=${shop}`))
              .status,
          ).toBe(200);
        }
        await prisma.syncJob.updateMany({
          where: {
            sourceShop: { in: [a, b] },
            operation: "CATALOG_IMPORT",
            status: "PENDING",
          },
          data: { availableAt: new Date(0) },
        });
        for (let tries = 0; tries < 20; tries++) {
          const open = await prisma.catalogSnapshot.count({
            where: { shopDomain: { in: [a, b] }, status: { not: "COMPLETED" } },
          });
          if (!open) break;
          await runWorkerOnce("worker:multi-app");
        }
        for (const shop of [a, b])
          expect(
            await prisma.productSnapshot.findMany({
              where: { shopDomain: shop },
              select: { title: true },
            }),
          ).toEqual([{ title: `Product of ${shop}` }]);
        // A write is refused before it reaches either store.
        const before = stub.outbound.length;
        for (const shop of [a, b])
          await expect(
            client.shopifyRequest(
              shop,
              PRODUCT_UPDATE,
              { product: { id: "gid://shopify/Product/1", title: "x" } },
              { write: true },
            ),
          ).rejects.toMatchObject({ code: "WRITES_DISABLED" });
        expect(stub.outbound).toHaveLength(before);
        // Every call reached the store it was for, with a token Shopify issued for it.
        const reads = stub.outbound.filter(({ path }) =>
          path.endsWith("/graphql.json"),
        );
        expect(new Set(reads.map(({ shop }) => shop))).toEqual(new Set([a, b]));
        expect(reads.length).toBeGreaterThan(10);
        expectOwnCredentials();
        expect(JSON.stringify(stub.tokenRequests)).not.toMatch(
          new RegExp(LEGACY.join("|")),
        );
      });
    });

    describe("secrets", () => {
      it("no part of SHOPIFY_APPS reaches a log, an answer, an address or a stored error, but the client ID Shopify's authorize address needs", async () => {
        const logged: unknown[] = [];
        for (const level of [
          "trace",
          "debug",
          "info",
          "warn",
          "error",
          "fatal",
        ] as const)
          vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
            logged.push(args);
          }) as never);
        answered.length = 0;
        // Sign-ins through both apps, a forged callback and an unserved store.
        const { shop } = await signIn(take("first"));
        await signIn(take("second"));
        const browser = new Browser();
        const authorize = authorizeUrl(
          await startSignIn(browser, take("second")),
        );
        await browser.visit(
          callback,
          callbackFor(authorize, "x", RETIRED_SECRET),
        );
        await startSignIn(new Browser(), stray());
        // Deliveries taken and refused.
        const uninstalled = await webhookRoute("webhooks.app.uninstalled.tsx");
        for (const secret of [
          otherApp(shop).clientSecret,
          appOf(shop).clientSecret,
        ])
          await deliver(
            uninstalled,
            "/webhooks/app/uninstalled",
            "app/uninstalled",
            shop,
            { id: 1, domain: shop, myshopify_domain: shop },
            secret,
          );
        // A worker refused a renewal, and a store no app serves.
        const { shop: refusedRenewal } = await signIn(take("first"));
        await due(refusedRenewal);
        stub.refresh = () => stub.json({ error: "invalid_client" }, 403);
        const failures = await Promise.allSettled([
          client.offlineExecutor(refusedRenewal),
          client.shopifyRequest(stray(), INSTALLATION_CHECK_QUERY),
        ]);
        const errors = failures.map((failure) =>
          failure.status === "rejected" ? String(failure.reason?.message) : "",
        );
        const stored = await prisma.$queryRaw<{ text: string }[]>`
          SELECT coalesce("lastError", '') AS text FROM "SyncJob"
          UNION ALL SELECT coalesce("lastError", '') FROM "ShopConnection"
          UNION ALL SELECT coalesce(details::text, '') FROM "AuditEvent"`;
        // The one place a client ID belongs: what Shopify's authorize page is asked with.
        const outside = answered.map((text) =>
          text.replace(/([?&])client_id=[^&]*/g, "$1"),
        );
        const everything = JSON.stringify([
          startupLog,
          logged,
          outside,
          errors,
          stored.map(({ text }) => text),
        ]);
        expect(answered.join()).toContain(stub.apps.first.clientId);
        // The start says which app serves each store, by six characters of its ID.
        for (const app of Object.values(stub.apps)) {
          expect(startupLog).toContain(
            `"clientId":"${app.clientId.slice(0, 6)}"`,
          );
          expect(startupLog).toContain(app.shops[0]);
        }
        for (const secret of [
          stub.setting,
          ...Object.values(stub.apps).flatMap((app) => [
            app.clientId,
            app.clientSecret,
          ]),
          ...LEGACY,
        ])
          expect(everything).not.toContain(secret);
      });
    });
  },
);
