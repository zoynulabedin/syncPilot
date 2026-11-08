import "@shopify/shopify-app-react-router/adapters/node";
// What every call below makes its requests through, as the library's own entry sets it.
import "@shopify/shopify-api/adapters/web-api";
import { randomBytes } from "node:crypto";
import {
  ApiVersion,
  LogSeverity,
  shopifyApi,
  type Session,
} from "@shopify/shopify-api";
import {
  addDocumentResponseHeaders as documentHeaders,
  assertSameOrigin,
  createAdminAuth,
  logSignInLibraryMessage,
} from "./services/admin-auth.server";
import { EncryptedSessionStorage } from "./services/session-storage.server";
import prisma from "./db.server";
import { resolveShopifyAppUrl } from "./services/environment.server";
import { requireActor } from "./services/authorization.server";
import {
  enforceActorLimit,
  enforceWebhookLimit,
} from "./services/rate-limit.server";
import {
  LOGIN_BODY_LIMIT,
  anonymousBodies,
  withBoundedBody,
} from "./services/request-body.server";
import {
  type AppCredentials,
  shopifyApps,
} from "./services/shopify-apps.server";
import { verifyWebhook } from "./services/webhook-verification.server";

const appUrl = resolveShopifyAppUrl();
const app = new URL(appUrl);
export const sessionStorage = new EncryptedSessionStorage(prisma);
const configured = shopifyApps();
/**
 * The one place credentials are chosen: the app that serves this store, and none for
 * a store no app serves. Every way to Shopify below starts here, so a store is only
 * ever reached through its own app.
 */
export const appCredentials = (shop: string) => configured.forShop(shop);

// shopifyApp builds one embedded API object for one app, and its authenticate.webhook
// loads, decrypts and refreshes the offline session before a route runs, answering
// 500 if any of that fails. Neither suits a dashboard outside the admin with an app
// for each store, so each app has one of these. It holds no session: the rows sign-in
// saves through a store's app are the ones the worker uses through that app.
const library = ({ apiKey, apiSecretKey }: AppCredentials) =>
  shopifyApi({
    apiKey,
    apiSecretKey,
    apiVersion: ApiVersion.October26,
    scopes: process.env.SCOPES?.split(","),
    hostName: app.host,
    hostScheme: app.protocol === "http:" ? "http" : "https",
    isEmbeddedApp: false,
    logger: { level: LogSeverity.Error, log: logSignInLibraryMessage },
    _logDisabledFutureFlags: false,
  });
const instances = new Map(
  configured.apps.map((credentials) => [credentials, library(credentials)]),
);
const appFor = (shop: string) => {
  const credentials = appCredentials(shop);
  return credentials && instances.get(credentials);
};
// A store no app serves is answered by the library all the same, from an instance
// whose secret is random and never leaves this process: a delivery naming that store
// fails exactly as a bad signature does. Nothing sent to Shopify ever comes from it.
const unserved = shopifyApi({
  apiKey: "no-app-serves-this-store",
  apiSecretKey: randomBytes(32).toString("base64url"),
  apiVersion: ApiVersion.October26,
  hostName: app.host,
  isEmbeddedApp: false,
  logger: { level: LogSeverity.Error, log: logSignInLibraryMessage },
  _logDisabledFutureFlags: false,
});
const adminAuth = createAdminAuth({
  apps: {
    forShop: appFor,
    // The library's reading of a typed domain, which needs no app's credentials.
    sanitizeShop: (shop) => unserved.utils.sanitizeShop(shop),
    // One app for every store may still sign cookies with its secret where no key is
    // set, as before. SHOPIFY_APPS refuses to start without one.
    cookieSecret: configured.only?.apiSecretKey,
  },
  sessionStorage,
  appUrl,
});

export const apiVersion = ApiVersion.October26;
export const addDocumentResponseHeaders = documentHeaders;
// Budgets apply only after authentication succeeds (a signed session cookie for the
// store a request names, body HMAC for webhooks), so rejected traffic never consumes
// a budget or reaches the limiter's table. Webhook shop/topic come from unsigned
// headers: each route names the topics it accepts, and destructive routes also prove
// the shop from the signed body. Per-IP limits belong at the reverse proxy; forwarding
// headers are not trusted.
export const authenticate = {
  admin: async (request: Request) => {
    const result = await adminAuth.authenticate(request);
    await enforceActorLimit(request, requireActor(result));
    // After the limit: this is the one check here that costs a call to Shopify.
    await adminAuth.proveLive(request, result.session);
    return result;
  },
  webhook: async (request: Request, topics: readonly string[]) => {
    const result = await verifyWebhook(
      {
        forShop: (shop) => appFor(shop)?.webhooks,
        unserved: unserved.webhooks,
      },
      request,
      topics,
    );
    await enforceWebhookLimit(result);
    return result;
  },
};
/**
 * The worker's access to one store, through the app that serves that store and no
 * other: where its token is kept, how a due one is renewed, and its Admin API client.
 * A store no app serves has none, and nothing is read or sent for it.
 */
export function offlineAccess(shop: string) {
  const api = appFor(shop);
  return (
    api && {
      id: api.session.getOfflineId(shop),
      refresh: async (refreshToken: string) =>
        (await api.auth.refreshToken({ shop, refreshToken })).session,
      graphql: (session: Session) => new api.clients.Graphql({ session }),
    }
  );
}
// Login validates the shop and sends the browser to Shopify, and reads a session only
// when a cookie names one. Anyone can reach it, so the form has to come from this app
// before its body is read, and that body is bounded. That post is what confirms a
// sign-in a link could only ask for, so another site must not be able to send it.
export const login = async (request: Request) => {
  if (request.method === "GET" || request.method === "HEAD")
    return adminAuth.login(request);
  assertSameOrigin(request, app.origin);
  const contentType = request.headers.get("Content-Type") || "";
  if (
    !contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")
  )
    throw new Response("Unsupported form encoding", { status: 415 });
  const body = await withBoundedBody(
    request,
    LOGIN_BODY_LIMIT,
    (text) => text,
    anonymousBodies,
  );
  return adminAuth.login(request, new URLSearchParams(body));
};
export const signIn = {
  entry: adminAuth.entry,
  callback: adminAuth.callback,
  logout: adminAuth.logout,
  otherStores: adminAuth.otherStores,
};
