import { z } from "zod";
import { normalizeShop } from "../domain/guards";
import { logger } from "./logger.server";

/** What the library is given for one app. */
export type AppCredentials = {
  apiKey: string | undefined;
  apiSecretKey: string;
};
export type ShopifyApps = {
  /** Every app once: each gets one library instance. */
  apps: AppCredentials[];
  /**
   * The app that serves a store. One app serves every store, as before. With
   * SHOPIFY_APPS only a store it lists has one, and any other has none.
   */
  forShop(shop: string): AppCredentials | undefined;
  /** The app, when one serves every store. */
  only?: AppCredentials;
  /** All the startup log may say: each store, and the start of its app's client ID. */
  served?: { clientId: string; shops: string[] }[];
};

/** Its message never holds anything from the setting but a store's domain. */
export class ShopifyAppsError extends Error {}

function refuse(problem: string): never {
  throw new ShopifyAppsError(`SHOPIFY_APPS ${problem}.`);
}
const app = z
  .object({
    clientId: z.string().regex(/^\S+$/),
    clientSecret: z.string().regex(/^\S+$/),
    shops: z.array(z.string()).min(1),
  })
  .strict();
/** Says where the setting is wrong from the issue's path, never from what is there. */
function problem({ code, path }: z.ZodError["issues"][number]) {
  const [index, field, item] = path;
  if (typeof index !== "number")
    return code === "too_small"
      ? "lists no app"
      : "must be a JSON array of apps";
  const at = `entry ${index + 1}`;
  if (field === undefined)
    return `${at} must hold clientId, clientSecret and shops, and nothing else`;
  if (typeof item === "number") return `${at}, store ${item + 1} is not text`;
  if (field === "shops" && code === "too_small") return `${at} lists no store`;
  return `${at} has no usable ${String(field)}`;
}

/**
 * One custom app per store, all served here: SHOPIFY_APPS is a JSON array of
 * { clientId, clientSecret, shops }. When it is set it is the only source, a store it
 * does not list has no app, and cookies need SESSION_ENCRYPTION_KEY, as there is no one
 * app's secret to fall back on. Without it, SHOPIFY_API_KEY and SHOPIFY_API_SECRET
 * serve every store exactly as before.
 */
export function parseShopifyApps(
  env: Record<string, string | undefined> = process.env,
): ShopifyApps {
  const setting = env.SHOPIFY_APPS?.trim();
  if (!setting) {
    const only = {
      apiKey: env.SHOPIFY_API_KEY,
      apiSecretKey: env.SHOPIFY_API_SECRET || "",
    };
    return { apps: [only], forShop: () => only, only };
  }
  if (!env.SESSION_ENCRYPTION_KEY)
    refuse(
      "needs SESSION_ENCRYPTION_KEY, which signs the browser's cookies for every app",
    );
  let json: unknown;
  try {
    json = JSON.parse(setting);
  } catch {
    // The parser's message quotes the setting.
    refuse("is not valid JSON");
  }
  const parsed = z.array(app).min(1).safeParse(json);
  if (!parsed.success) refuse(problem(parsed.error.issues[0]));
  const byShop = new Map<string, AppCredentials>();
  const clientIds = new Set<string>();
  const served: { clientId: string; shops: string[] }[] = [];
  const apps = parsed.data.map(({ clientId, clientSecret, shops }, index) => {
    if (clientIds.has(clientId))
      refuse(`entry ${index + 1} repeats the client ID of an earlier entry`);
    clientIds.add(clientId);
    const credentials = { apiKey: clientId, apiSecretKey: clientSecret };
    const names = shops.map((shop, item) => {
      let name = "";
      try {
        name = normalizeShop(shop);
      } catch {
        refuse(
          `entry ${index + 1}, store ${item + 1} is not a myshopify.com domain`,
        );
      }
      if (byShop.has(name)) refuse(`lists ${name} more than once`);
      byShop.set(name, credentials);
      return name;
    });
    served.push({ clientId: clientId.slice(0, 6), shops: names });
    return credentials;
  });
  return {
    apps,
    forShop(shop) {
      try {
        return byShop.get(normalizeShop(shop));
      } catch {
        return undefined;
      }
    },
    served,
  };
}

let configured: ShopifyApps | undefined;
/** Read once in a process, which refuses to start when it cannot be used. */
export function shopifyApps() {
  if (!configured) {
    configured = parseShopifyApps();
    if (configured.served)
      logger.info(
        { apps: configured.served },
        "Each store is served by its own Shopify app",
      );
  }
  return configured;
}
