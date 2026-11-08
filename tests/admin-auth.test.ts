import "@shopify/shopify-api/adapters/web-api";
import {
  ApiVersion,
  LogSeverity,
  Session,
  shopifyApi,
} from "@shopify/shopify-api";
import { createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createCookie } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../app/services/logger.server", () => ({
  logger: { warn: mocks.warn, info: vi.fn(), error: vi.fn() },
  safeError: (error: unknown) => error,
  scrubSecrets: (text: string) => text,
}));
vi.mock("../app/db.server", () => ({ default: {} }));
import {
  addDocumentResponseHeaders,
  assertSameOrigin,
  createAdminAuth,
  logSignInLibraryMessage,
  PAGE_CHECK_RECORDS,
  safeReturnPath,
  type SignInApps,
  UNSERVED_STORE,
} from "../app/services/admin-auth.server";
import { storePath } from "../app/domain/store-binding";
import { cookieSigningKey } from "../app/services/token-crypto.server";

const ORIGIN = "https://sync.example.invalid";
const STORE = "x.myshopify.com";
afterEach(() => vi.unstubAllEnvs());
const api = (
  apiSecretKey: string,
  scopes?: string[],
  apiKey = "synthetic-key",
) =>
  shopifyApi({
    apiKey,
    apiSecretKey,
    apiVersion: ApiVersion.October26,
    ...(scopes ? { scopes } : {}),
    hostName: "sync.example.invalid",
    isEmbeddedApp: false,
    logger: { level: LogSeverity.Error, log: () => undefined },
    _logDisabledFutureFlags: false,
  });
/** One app for every store, as a server without SHOPIFY_APPS has. */
const oneApp = (instance: ReturnType<typeof api>): SignInApps => ({
  forShop: () => instance,
  sanitizeShop: (shop) => instance.utils.sanitizeShop(shop),
  cookieSecret: instance.config.apiSecretKey,
});
/** A session cookie for a store, under whatever key a test says this server has. */
const sessionCookie = async (key: string, shop = STORE) =>
  (
    await createCookie(`syncpilot_session.${shop}`, {
      secrets: [key],
    }).serialize("some-session")
  ).split(";")[0];

describe("store paths", () => {
  it.each([
    ["/app", `/app?shop=${STORE}`],
    ["/app/rules", `/app/rules?shop=${STORE}`],
    ["/app/rules?edit=abc", `/app/rules?edit=abc&shop=${STORE}`],
    ["/app?page=2#top", `/app?page=2&shop=${STORE}#top`],
    ["?page=2", `?page=2&shop=${STORE}`],
    ["/app/rules?shop=other.myshopify.com", `/app/rules?shop=${STORE}`],
  ])("names the store on %s", (path, expected) => {
    expect(storePath(path, STORE)).toBe(expected);
  });

  it.each([
    "/privacy",
    "/auth/login",
    "/application",
    "https://evil.example/app",
  ])("leaves %s alone, which is not the dashboard", (path) => {
    expect(storePath(path, STORE)).toBe(path);
  });

  it("leaves a path alone when there is no store to name", () => {
    expect(storePath("/app/rules", null)).toBe("/app/rules");
    expect(storePath("/app/rules", undefined)).toBe("/app/rules");
  });
});

describe("return paths", () => {
  it.each([
    ["/app", "/app"],
    ["/app/", "/app/"],
    ["/app/rules", "/app/rules"],
    ["/app/rules?edit=abc&page=2", "/app/rules?edit=abc&page=2"],
    ["/app/products?q=a%20b", "/app/products?q=a+b"],
  ])("keeps %s", (value, expected) => {
    expect(safeReturnPath(value)).toBe(expected);
  });

  it.each([
    ["an absolute URL", "https://evil.example/app"],
    ["a protocol-relative URL", "//evil.example/app"],
    ["backslashes a browser reads as slashes", "/\\evil.example/app"],
    ["only backslashes", "\\\\evil.example\\app"],
    ["a tab a browser drops", "/\t/evil.example/app"],
    ["a newline a browser drops", "/\n/evil.example/app"],
    ["a scheme", "javascript:alert(1)"],
    ["a path out of the dashboard", "/app/../auth/logout"],
    ["an encoded path out of it", "/app/%2e%2e/auth/logout"],
    ["a backslash path out of it", "/app\\..\\auth\\logout"],
    ["another page of the app", "/auth/login"],
    ["the landing page", "/"],
    ["a longer name that starts the same", "/application"],
    ["an encoded slash that starts the same", "/app%2f..%2f..%2fevil"],
    ["nothing", ""],
    ["a relative path", "app/rules"],
    ["too much for a cookie", `/app/${"x".repeat(2048)}`],
    [
      "what only becomes too much for a cookie once encoded",
      `/app/${"€".repeat(1000)}`,
    ],
    ["a query that does", `/app/rules?q=${"€".repeat(1000)}`],
    ["something that is not text", 42],
    ["a missing value", null],
    ["a form's repeated value", ["/app", "//evil.example"]],
  ])("sends %s to the dashboard", (_, value) => {
    expect(safeReturnPath(value)).toBe("/app");
  });

  it("never keeps what Shopify signs or what an embedded load carried", () => {
    expect(
      safeReturnPath(
        "/app/rules?edit=1&id_token=jwt&hmac=abc&host=def&shop=x.myshopify.com&timestamp=1&embedded=1&session=s&locale=en&code=c&state=t&signature=g&_routes=r",
      ),
    ).toBe("/app/rules?edit=1");
  });
});

describe("the same-origin check", () => {
  const request = (method: string, headers: Record<string, string> = {}) =>
    new Request(`${ORIGIN}/app/rules`, { method, headers });
  const status = (candidate: Request) => {
    try {
      assertSameOrigin(candidate, ORIGIN);
      return "allowed";
    } catch (error) {
      return (error as Response).status;
    }
  };

  it.each(["GET", "HEAD"])("leaves %s alone", (method) => {
    expect(status(request(method, { Origin: "https://evil.example" }))).toBe(
      "allowed",
    );
    expect(status(request(method))).toBe("allowed");
  });

  it.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])(
    "holds %s to it",
    (method) => {
      expect(status(request(method, { Origin: ORIGIN }))).toBe("allowed");
      expect(status(request(method))).toBe(403);
      expect(status(request(method, { Origin: "https://evil.example" }))).toBe(
        403,
      );
    },
  );

  it("judges by the configured app URL, not what a proxy says this host is", () => {
    const proxied = new Request("http://internal:3000/app/rules", {
      method: "POST",
      headers: { Origin: "http://internal:3000" },
    });
    expect(status(proxied)).toBe(403);
  });

  it("falls back to Sec-Fetch-Site only when Origin is absent", () => {
    expect(status(request("POST", { "Sec-Fetch-Site": "same-origin" }))).toBe(
      "allowed",
    );
    for (const site of ["same-site", "cross-site", "none"])
      expect(status(request("POST", { "Sec-Fetch-Site": site }))).toBe(403);
    expect(
      status(
        request("POST", {
          Origin: "null",
          "Sec-Fetch-Site": "same-origin",
        }),
      ),
    ).toBe(403);
  });
});

describe("document headers", () => {
  const headersFor = () => {
    const headers = new Headers();
    addDocumentResponseHeaders(headers);
    return headers;
  };

  it("no document can be framed", () => {
    const headers = headersFor();
    expect(headers.get("Content-Security-Policy")).toBe(
      "frame-ancestors 'none'",
    );
    expect(headers.get("X-Frame-Options")).toBe("DENY");
    expect(headers.get("Link")).toBeNull();
  });

  it("no document is kept, so the dashboard cannot be, however its path is spelled", () => {
    expect(headersFor().get("Cache-Control")).toBe("no-store");
  });
});

describe("the library's logging", () => {
  it("loses the context, where the library puts the state it held", () => {
    logSignInLibraryMessage(
      LogSeverity.Error,
      "[shopify-api/ERROR] Invalid OAuth callback | {shop: x.myshopify.com, stateFromCookie: held-state}",
    );
    const logged = JSON.stringify(mocks.warn.mock.calls);
    expect(logged).toContain("Invalid OAuth callback");
    expect(logged).not.toContain("held-state");
  });
});

describe("configuration", () => {
  it("refuses to begin a sign-in that would ask for no permissions", async () => {
    const auth = createAdminAuth({
      apps: oneApp(api("synthetic-secret")),
      sessionStorage: {
        loadSession: async () => undefined,
        storeSession: async () => true,
      },
      appUrl: ORIGIN,
    });
    await expect(
      auth.login(
        new Request(`${ORIGIN}/auth/login`, { method: "POST" }),
        new URLSearchParams({ shop: STORE }),
      ),
    ).rejects.toThrow("SCOPES");
  });
});

describe("a session store that is down", () => {
  // No encryption key in these tests, so the app's secret stands in for one.
  const key = () =>
    createHmac("sha256", "synthetic-secret")
      .update("syncpilot/sign-in-cookies/v1")
      .digest("base64url");
  const down = () =>
    createAdminAuth({
      apps: oneApp(api("synthetic-secret", ["read_products"])),
      sessionStorage: {
        loadSession: async () => {
          throw new Error("The session table is not there");
        },
        storeSession: async () => true,
      },
      appUrl: ORIGIN,
    });

  it("is an error, not a reason to send someone with a session off to Shopify", async () => {
    vi.stubEnv("SESSION_ENCRYPTION_KEY", "");
    await expect(
      down().login(
        new Request(`${ORIGIN}/auth/login?shop=${STORE}`, {
          headers: { Cookie: await sessionCookie(key()) },
        }),
      ),
    ).rejects.toThrow("session table");
  });

  it("does not matter to someone with no session, who it is never read for", async () => {
    await expect(
      down().login(new Request(`${ORIGIN}/auth/login?shop=${STORE}`)),
    ).resolves.toEqual({ confirming: STORE });
    const outcome = await down()
      .login(
        new Request(`${ORIGIN}/auth/login`, { method: "POST" }),
        new URLSearchParams({ shop: STORE }),
      )
      .catch((thrown: unknown) => thrown);
    expect((outcome as Response).status).toBe(302);
  });
});

describe("the key that signs a browser's cookies", () => {
  const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  const OTHER_KEY = Buffer.alloc(32, 9).toString("base64");
  const auth = (apiSecretKey: string) =>
    createAdminAuth({
      apps: oneApp(api(apiSecretKey, ["read_products"])),
      sessionStorage: {
        loadSession: async () => undefined,
        storeSession: async () => true,
      },
      appUrl: ORIGIN,
    });
  const accepts = async (apiSecretKey: string, key: string) =>
    (
      await auth(apiSecretKey).otherStores(
        new Request(ORIGIN, { headers: { Cookie: await sessionCookie(key) } }),
        "another.myshopify.com",
      )
    ).includes(STORE);

  it("belongs to the server, so any app on it reads the cookie and the app's secret does not", async () => {
    vi.stubEnv("SESSION_ENCRYPTION_KEY", ENCRYPTION_KEY);
    const key = cookieSigningKey()!;
    expect(key).not.toBe(ENCRYPTION_KEY);
    expect(await accepts("first-app-secret", key)).toBe(true);
    expect(await accepts("second-app-secret", key)).toBe(true);
    expect(await accepts("first-app-secret", "first-app-secret")).toBe(false);
  });

  it("changes with the server's key", async () => {
    vi.stubEnv("SESSION_ENCRYPTION_KEY", OTHER_KEY);
    const other = cookieSigningKey()!;
    vi.stubEnv("SESSION_ENCRYPTION_KEY", ENCRYPTION_KEY);
    expect(cookieSigningKey()).not.toBe(other);
    expect(await accepts("first-app-secret", other)).toBe(false);
  });

  it("is required in production, so the app's secret is never the key there", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SESSION_ENCRYPTION_KEY", "");
    expect(() => cookieSigningKey()).toThrow("SESSION_ENCRYPTION_KEY");
  });
});

describe("asking Shopify about a session when a page opens", () => {
  const SCOPES = ["read_products"];
  const session = (id: string) =>
    new Session({
      id,
      shop: STORE,
      state: "",
      isOnline: true,
      accessToken: `token-for-${id}`,
      scope: SCOPES.join(),
      onlineAccessInfo: { associated_user: { id: 1 } } as never,
    });
  /** An instance whose only way to Shopify is a client that notes who was asked about. */
  const counting = () => {
    const asked: string[] = [];
    const real = api("synthetic-secret", SCOPES);
    const auth = createAdminAuth({
      apps: oneApp({
        ...real,
        clients: {
          ...real.clients,
          Graphql: class {
            private id: string;
            constructor({ session: { id } }: { session: Session }) {
              this.id = id;
            }
            request = async () => {
              asked.push(this.id);
              return { data: { shop: { id: "gid://shopify/Shop/1" } } };
            };
          } as never,
        },
      }),
      sessionStorage: {
        loadSession: async (id) => session(id),
        storeSession: async () => true,
      },
      appUrl: ORIGIN,
    });
    return { auth, asked };
  };
  const page = (headers: HeadersInit = {}) =>
    new Request(`${ORIGIN}/app?shop=${STORE}`, { headers });

  it("is not part of authenticating, which makes no call", async () => {
    vi.stubEnv(
      "SESSION_ENCRYPTION_KEY",
      Buffer.alloc(32, 7).toString("base64"),
    );
    const { auth, asked } = counting();
    const request = page({ Cookie: await sessionCookie(cookieSigningKey()!) });
    const { session: found } = await auth.authenticate(request);
    expect(found.id).toBe("some-session");
    expect(asked).toEqual([]);
    await auth.proveLive(request, found);
    expect(asked).toEqual(["some-session"]);
  });

  it("is kept for so many sessions: past that the oldest goes, and is only asked about again", async () => {
    const { auth, asked } = counting();
    for (let n = 0; n <= PAGE_CHECK_RECORDS; n += 1)
      await auth.proveLive(page(), session(`session-${n}`));
    expect(asked).toHaveLength(PAGE_CHECK_RECORDS + 1);
    await auth.proveLive(page(), session(`session-${PAGE_CHECK_RECORDS}`));
    await auth.proveLive(page(), session("session-1"));
    expect(asked).toHaveLength(PAGE_CHECK_RECORDS + 1);
    await auth.proveLive(page(), session("session-0"));
    expect(asked).toHaveLength(PAGE_CHECK_RECORDS + 2);
    expect(asked.at(-1)).toBe("session-0");
  });

  it("is each instance's own", async () => {
    const first = counting();
    const second = counting();
    await first.auth.proveLive(page(), session("the-same"));
    await second.auth.proveLive(page(), session("the-same"));
    expect(first.asked).toEqual(["the-same"]);
    expect(second.asked).toEqual(["the-same"]);
  });
});

describe("the links and forms under /app", () => {
  const inDirectory = (directory: string, name: RegExp) =>
    readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && name.test(entry.name))
      .map((entry) => `${directory}/${entry.name}`);
  // The one component that may import them is ui.tsx, which everything else uses, and
  // the sign-in screen, which is not under /app and posts before there is a session.
  const routes = [
    ...inDirectory("app/routes", /^app.*\.tsx$/),
    ...inDirectory("app/components", /\.tsx$/).filter(
      (file) => !/\/(?:ui|sign-in-screen)\.tsx$/.test(file),
    ),
  ];

  it("are all looked at", () => {
    expect(routes.length).toBeGreaterThanOrEqual(14);
  });

  it.each(routes)("%s has none that could lose the tab's store", (file) => {
    const text = readFileSync(file, "utf8");
    const fromRouter = [
      ...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"react-router"/g),
    ]
      .map(([, names]) => names)
      .join();
    expect(fromRouter).not.toMatch(
      /\b(?:Form|Link|NavLink|useFetcher|useSubmit|useNavigate|redirect)\b/,
    );
    // The one plain form is the sign-out, which is not under /app.
    const plainForms = [...text.matchAll(/<form\b/g)].length;
    expect(plainForms).toBe(file.endsWith("routes/app.tsx") ? 1 : 0);
  });
});

describe("the app's credentials", () => {
  const sources = (directory: string): string[] =>
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(ts|tsx)$/.test(entry.name))
      .map((entry) => `${entry.parentPath}/${entry.name}`);

  const found = (pattern: RegExp) =>
    [...sources("app"), ...sources("scripts")].flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(pattern)].map(() =>
        file.replaceAll("\\", "/"),
      ),
    );

  it("are read in one place, and an instance holding them is built in one place", () => {
    expect(found(/env\.SHOPIFY_(?:API_KEY|API_SECRET|APPS)\b/g)).toEqual([
      "app/services/shopify-apps.server.ts",
      "app/services/shopify-apps.server.ts",
      "app/services/shopify-apps.server.ts",
    ]);
    // Each app's instance, and the one for a store no app serves, whose secret is random.
    expect(found(/\bshopifyApi\(/g)).toEqual([
      "app/shopify.server.ts",
      "app/shopify.server.ts",
    ]);
    // shopifyApp holds one app's credentials and refreshes tokens by itself.
    expect(found(/\bshopifyApp\(|\bunauthenticated\.admin\(/g)).toEqual([]);
    const server = readFileSync("app/shopify.server.ts", "utf8");
    expect(server).toMatch(
      /export const appCredentials = \(shop: string\) =>\s*configured\.forShop\(shop\)/,
    );
  });
});

describe("one app for each store", () => {
  const SCOPES = ["read_products"];
  const FIRST = "first-store.myshopify.com";
  const SECOND = "second-store.myshopify.com";
  const instances: Record<string, ReturnType<typeof api>> = {
    [FIRST]: api("synthetic-first-secret", SCOPES, "synthetic-first-key"),
    [SECOND]: api("synthetic-second-secret", SCOPES, "synthetic-second-key"),
  };
  const perStore: SignInApps = {
    forShop: (shop) => instances[shop],
    sanitizeShop: (shop) => instances[FIRST].utils.sanitizeShop(shop),
  };
  const auth = () =>
    createAdminAuth({
      apps: perStore,
      sessionStorage: {
        loadSession: async () => undefined,
        storeSession: async () => true,
      },
      appUrl: ORIGIN,
    });
  const choose = (shop: string) =>
    auth()
      .login(
        new Request(`${ORIGIN}/auth/login`, { method: "POST" }),
        new URLSearchParams({ shop }),
      )
      .catch((thrown: unknown) => thrown);

  it("never signs cookies with an app's secret, so it does not start without the server's key", () => {
    vi.stubEnv("SESSION_ENCRYPTION_KEY", "");
    expect(() => auth()).toThrow("SESSION_ENCRYPTION_KEY");
    vi.stubEnv(
      "SESSION_ENCRYPTION_KEY",
      Buffer.alloc(32, 7).toString("base64"),
    );
    expect(() => auth()).not.toThrow();
  });

  it("asks Shopify for each store with that store's own app", async () => {
    vi.stubEnv(
      "SESSION_ENCRYPTION_KEY",
      Buffer.alloc(32, 7).toString("base64"),
    );
    for (const [shop, clientId] of [
      [FIRST, "synthetic-first-key"],
      [SECOND, "synthetic-second-key"],
    ]) {
      const started = (await choose(shop)) as Response;
      expect(started.status).toBe(302);
      const authorize = new URL(started.headers.get("Location")!);
      expect(authorize.hostname).toBe(shop);
      expect(authorize.searchParams.get("client_id")).toBe(clientId);
    }
  });

  it("starts nothing for a store no app here serves, typed or linked, and says why", async () => {
    vi.stubEnv(
      "SESSION_ENCRYPTION_KEY",
      Buffer.alloc(32, 7).toString("base64"),
    );
    const other = "third-store.myshopify.com";
    expect(await choose(other)).toEqual({ shop: UNSERVED_STORE, typed: other });
    expect(
      await auth().login(new Request(`${ORIGIN}/auth/login?shop=${other}`)),
    ).toEqual({ shop: UNSERVED_STORE, typed: other });
    // A typing mistake is still one, for every store.
    expect(await choose("not a store")).toMatchObject({ typed: "not a store" });
    expect(await choose("not a store")).not.toMatchObject({
      shop: UNSERVED_STORE,
    });
  });
});

describe("App Bridge", () => {
  const sources = (directory: string): string[] =>
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(ts|tsx)$/.test(entry.name))
      .map((entry) => `${entry.parentPath}/${entry.name}`);

  it("is gone from the code and the dependencies", () => {
    for (const file of sources("app")) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/app-bridge|NavMenu|AppProvider/);
    }
    const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(manifest.dependencies)).not.toContain(
      "@shopify/app-bridge-react",
    );
    expect(readFileSync("vite.config.ts", "utf8")).not.toContain("app-bridge");
  });

  it("nothing looks for what an embedded load used to put in the URL", () => {
    for (const file of sources("app/routes"))
      expect(readFileSync(file, "utf8"), file).not.toMatch(
        /\b(?:id_token|embedded)\b|get\("host"\)|window\.shopify|\bshopify\.(?:toast|idToken|modal|saveBar)/,
      );
  });
});
