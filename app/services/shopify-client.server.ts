import type { Session } from "@shopify/shopify-api";
import prisma from "../db.server";
import { normalizeShop } from "../domain/guards";
import { SyncError } from "../domain/sync";
import {
  GATE_CODES,
  GATE_MESSAGES,
  closedGate,
  requiredGates,
  type GateRequest,
} from "../domain/write-gates";
import { UnreadableSessionError } from "./session-storage.server";

export type GraphQLExecutor = (
  document: string,
  options: { variables?: Record<string, unknown>; signal?: AbortSignal },
) => Promise<Response>;
/**
 * The stock lane always keeps room in a store's budget: a catalog call waits while
 * what is left after it would be under 30% of the bucket (WPAS-v2 section 6).
 */
export type RequestLane = "stock" | "catalog";
type RequestOptions = GateRequest & {
  lane?: RequestLane;
  execute?: GraphQLExecutor;
};
/** One store's token and client, through the app that serves it. */
type OfflineAccess = NonNullable<
  ReturnType<(typeof import("../shopify.server"))["offlineAccess"]>
>;
type ThrottleStatus = {
  currentlyAvailable: number;
  restoreRate: number;
  maximumAvailable?: number;
};
type Envelope<T> = {
  data?: T;
  errors?: { extensions?: { code?: string } }[];
  extensions?: {
    cost?: {
      throttleStatus?: ThrottleStatus;
      requestedQueryCost?: number;
    };
  };
};
/** Per shop, what the last answer said of the bucket, and when (this process only). */
type Budget = {
  currentlyAvailable: number;
  maximumAvailable: number;
  restoreRate: number;
  at: number;
};
const budgets = new Map<string, Budget>();
/** What each document asked for last time, by operation; unknown ones are guessed. */
const costs = new Map<string, number>();
const UNKNOWN_COST = 100;
const CATALOG_RESERVE = 0.3;
const MAX_BUDGET_WAIT_MS = 25_000;
const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const operationName = (document: string) =>
  /\b(?:query|mutation)\s+([_A-Za-z][_0-9A-Za-z]*)/.exec(document)?.[1] ??
  "anonymous";

/** How long this call must wait for its lane's share of the bucket. */
export function budgetWait(
  budget: Budget | undefined,
  cost: number,
  lane: RequestLane,
  now: number,
) {
  if (!budget || budget.restoreRate <= 0) return 0;
  const available = Math.min(
    budget.maximumAvailable,
    budget.currentlyAvailable + ((now - budget.at) / 1000) * budget.restoreRate,
  );
  const needed =
    lane === "catalog"
      ? cost + CATALOG_RESERVE * budget.maximumAvailable
      : cost;
  if (available >= needed) return 0;
  return Math.min(
    MAX_BUDGET_WAIT_MS,
    Math.ceil(((needed - available) / budget.restoreRate) * 1000),
  );
}

/** Retry-After in seconds, from a Response or the library's error shapes. */
function retryAfterHeader(source: unknown) {
  const headers =
    source && typeof source === "object" && "headers" in source
      ? (source as { headers?: unknown }).headers
      : undefined;
  let value: unknown;
  if (headers instanceof Headers) value = headers.get("Retry-After");
  else if (headers && typeof headers === "object") {
    const entry = Object.entries(headers).find(
      ([name]) => name.toLowerCase() === "retry-after",
    )?.[1];
    value = Array.isArray(entry) ? entry[0] : entry;
  }
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}
function throttled(message: string, retryAfterMs?: number) {
  const error = new SyncError("THROTTLED", message, true);
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
  return error;
}
/** From throttleStatus: how long until the bucket holds what this call asked for. */
function throttleWait(cost: Envelope<unknown>["extensions"]) {
  const status = cost?.cost?.throttleStatus;
  const requested = cost?.cost?.requestedQueryCost;
  if (!status || !(status.restoreRate > 0) || requested === undefined)
    return undefined;
  return Math.max(
    1000,
    Math.ceil(
      ((requested - status.currentlyAvailable) / status.restoreRate) * 1000,
    ),
  );
}
/** The library's calls to the token endpoint take no signal, so this stands in. */
export const TOKEN_DEADLINE_MS = 15_000;
/**
 * A minute earlier than the library's own refresh would start, which took no lock and
 * is no longer used: a request is never handed a token about to run out.
 */
const REFRESH_WINDOW_MS = 6 * 60_000;
const TOKEN_LOCK_CONNECTION_WAIT_MS = 5_000;
/**
 * As long as one holder can take. PostgreSQL goes on waiting for a lock after Prisma's
 * timeout has passed, so a waiter has this limit of its own, and gets in with at least
 * a whole deadline of the timeout left. What is added to each is reading and storing.
 */
const TOKEN_LOCK_WAIT_MS = TOKEN_DEADLINE_MS + 5_000;
const TOKEN_LOCK_TIMEOUT_MS = TOKEN_LOCK_WAIT_MS + TOKEN_DEADLINE_MS + 5_000;

export function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Shopify timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * The library throws rather than returning an envelope: GraphqlQueryError holds a
 * fetch response, and HttpResponseError holds its status as `code`.
 */
export function shopifyFailureStatus(error: unknown) {
  const failed =
    typeof error === "object" && error && "response" in error
      ? (error.response as { status?: number; code?: number } | undefined)
      : undefined;
  return failed?.status ?? failed?.code;
}

const authorizationExpired = () =>
  new SyncError(
    "AUTH_FAILURE",
    "Shopify authorization expired. Open SyncPilot from the affected store's Shopify admin to reconnect.",
  );

/**
 * One token operation for a store at a time, across every process. Shopify documents
 * why: two refreshes at once can leave one holder with a token the other has replaced,
 * and a grant during a refresh makes one of the two answers invalid as it arrives.
 * `work` must not call anything that wants this lock, which offlineExecutor does.
 * The session adapter takes connections of its own, so this needs two at once, and
 * three inside another transaction, which is where the worker's writes reach it. A
 * pool of fewer fails every refresh due there. Prisma's default pool is never fewer.
 */
export function withOfflineTokenLock<T>(
  shop: string,
  work: (stillHeld: () => Promise<unknown>) => Promise<T>,
) {
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('lock_timeout', ${String(TOKEN_LOCK_WAIT_MS)}, true)`;
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`offline-token:${shop}`}))::text`;
      return work(() => tx.$queryRaw`SELECT 1`);
    },
    { maxWait: TOKEN_LOCK_CONNECTION_WAIT_MS, timeout: TOKEN_LOCK_TIMEOUT_MS },
  );
}

/**
 * The library's refresh helper turns almost every failure into a bare 500, so a 503
 * would read like a dead token: the job gives up and the next sign-in mints a new
 * grant, which retires the refresh token that was fine. So a refresh that is due
 * happens here. Every way a token can be finished, Shopify answers with a 401, and
 * only that counts as refusing it. A 429, a 5xx or no answer at all can be retried
 * with the same token, as Shopify documents. Anything else, such as a 400 for a
 * malformed body or a 403 for bad client credentials, is about this app's request
 * rather than the store's token, so no new grant would mend it, and it looks the same
 * however often it is sent.
 */
async function refreshWhenDue(
  runtime: typeof import("../shopify.server"),
  access: OfflineAccess,
  shop: string,
): Promise<Session> {
  const load = () =>
    runtime.sessionStorage.loadSession(access.id).catch((error: unknown) => {
      if (error instanceof UnreadableSessionError) return undefined;
      throw error;
    });
  const dueToken = (session: Session) =>
    session.isExpired(REFRESH_WINDOW_MS) ? session.refreshToken : undefined;
  const seen = await load();
  if (!seen) throw authorizationExpired();
  if (!dueToken(seen)) return seen;
  // Single flight in this process: the worker's two loops share stores, so calls
  // that find the same token due share one refresh, and one lock transaction, rather
  // than queueing a connection each behind the lock.
  const running = refreshing.get(shop);
  if (running) return running;
  const refresh = lockedRefresh(runtime, access, shop, load, dueToken).finally(
    () => refreshing.delete(shop),
  );
  refreshing.set(shop, refresh);
  return refresh;
}
const refreshing = new Map<string, Promise<Session>>();
function lockedRefresh(
  runtime: typeof import("../shopify.server"),
  access: OfflineAccess,
  shop: string,
  load: () => Promise<Session | undefined>,
  dueToken: (session: Session) => string | undefined,
) {
  return withOfflineTokenLock(shop, async (stillHeld) => {
    // The row again: another process may have renewed it during the wait.
    const stored = await load();
    if (!stored) throw authorizationExpired();
    const refreshToken = dueToken(stored);
    if (!refreshToken) return stored;
    // Sent, and its answer read, only while the lock is held. A transaction past its
    // timeout has let the lock go, and anything Shopify said may have been overtaken
    // since, a 401 included, so it comes out as a retry. Shopify keeps the token it
    // was given usable until the newer one is used, so that retry is safe.
    await stillHeld();
    const answer = await withDeadline(
      access.refresh(refreshToken),
      TOKEN_DEADLINE_MS,
    ).then(
      (session) => ({ session }),
      (error: unknown) => ({ error }),
    );
    await stillHeld();
    if ("error" in answer) {
      const status = shopifyFailureStatus(answer.error);
      if (status === 401) throw authorizationExpired();
      if (status !== undefined && status !== 429 && status < 500)
        throw new SyncError(
          "CONFIGURATION_ERROR",
          "Shopify refused to renew this store's access token. Check the app's API credentials.",
        );
      throw new SyncError(
        "NETWORK_TIMEOUT",
        "Shopify could not renew this store's access token. The worker will retry.",
        true,
      );
    }
    await runtime.sessionStorage.storeSession(answer.session);
    return answer.session;
  });
}

export async function offlineExecutor(
  shopDomain: string,
): Promise<GraphQLExecutor> {
  const shop = normalizeShop(shopDomain);
  const connection = await prisma.shopConnection.findUnique({
    where: { shopDomain: shop },
  });
  if (
    !connection ||
    connection.status !== "CONNECTED" ||
    connection.uninstalledAt
  )
    throw new SyncError("UNINSTALLED", "The shop installation is inactive.");
  // The official library decrypts via the configured session adapter.
  let runtime: typeof import("../shopify.server");
  try {
    runtime = await import("../shopify.server");
  } catch {
    throw new SyncError(
      "CONFIGURATION_ERROR",
      "The worker could not initialize Shopify. Check its app URL, API credentials and session encryption key.",
    );
  }
  const access = runtime.offlineAccess(shop);
  if (!access)
    throw new SyncError(
      "CONFIGURATION_ERROR",
      "No Shopify app on this server serves this store. Add the store to SHOPIFY_APPS.",
    );
  try {
    const session = await refreshWhenDue(runtime, access, shop);
    // Asked as the library's own admin client asks, without the refresh that client
    // does by itself, with whichever app it was built for and no lock.
    return async (document, { variables, signal }) =>
      new Response(
        JSON.stringify(
          await access
            .graphql(session)
            .request(document, { variables, retries: 0, signal }),
        ),
      );
  } catch (error) {
    if (error instanceof SyncError) throw error;
    // Nothing reached the Admin API: the database, or the token lock running out of time.
    throw new SyncError(
      "NETWORK_TIMEOUT",
      "SyncPilot could not load this store's Shopify access. The worker will retry.",
      true,
    );
  }
}

/**
 * Only accepts an installed shop; callers additionally enforce workspace/actor access.
 * Never returns tokens. Every write is gated here, before any network call, by the
 * gates its document needs (WRITE_GATES) and any its options add: a mutation that is
 * not listed is refused, and a mutation sent without options still meets its gates.
 */
export async function shopifyRequest<T>(
  shopDomain: string,
  document: string,
  variables: Record<string, unknown> = {},
  options: RequestOptions = {},
): Promise<T> {
  const verdict = requiredGates(document, variables, options);
  if ("refused" in verdict)
    throw new SyncError(
      "UNKNOWN_MUTATION",
      "This mutation is not one SyncPilot may send.",
    );
  if (verdict.write) {
    const closed = closedGate(verdict.gates);
    if (closed) throw new SyncError(GATE_CODES[closed], GATE_MESSAGES[closed]);
  }
  const write = verdict.write;
  const shop = normalizeShop(shopDomain);
  const execute = options.execute ?? (await offlineExecutor(shop));
  const name = operationName(document);
  const defer = budgetWait(
    budgets.get(shop),
    costs.get(name) ?? UNKNOWN_COST,
    options.lane ?? "catalog",
    Date.now(),
  );
  if (defer > 0) await wait(defer);
  let response: Response;
  try {
    response = await execute(document, {
      variables,
      signal: AbortSignal.timeout(25_000),
    });
  } catch (error) {
    if (error instanceof SyncError) throw error;
    const status = shopifyFailureStatus(error);
    if (status === 401 || status === 403)
      throw new SyncError(
        "AUTH_FAILURE",
        "Shopify access was revoked or required scopes are missing.",
      );
    if (status === 429)
      throw throttled(
        "Shopify rate limit reached. The worker will retry.",
        retryAfterHeader((error as { response?: unknown }).response),
      );
    const code =
      typeof error === "object" && error && "body" in error
        ? JSON.stringify((error.body as { errors?: unknown })?.errors ?? {})
        : "";
    if (code.includes("THROTTLED"))
      throw throttled(
        "Shopify query cost budget was exhausted.",
        throttleWait(
          (error as { body?: Envelope<unknown> }).body?.extensions ?? undefined,
        ),
      );
    throw new SyncError(
      write ? "UNKNOWN_OUTCOME" : "NETWORK_TIMEOUT",
      write
        ? "The mutation outcome is uncertain. Review live state and create a fresh preview."
        : "Shopify did not respond. The worker will retry.",
      !write,
      write,
    );
  }
  if (response.status === 401 || response.status === 403)
    throw new SyncError(
      "AUTH_FAILURE",
      "Shopify authorization or a required API scope is missing.",
    );
  if (response.status === 429)
    throw throttled(
      "Shopify rate limit reached. The worker will retry.",
      retryAfterHeader(response),
    );
  if (!response.ok)
    throw new SyncError(
      "SHOPIFY_5XX",
      "Shopify returned an unsuccessful response.",
      !write,
      write,
    );
  let body: Envelope<T>;
  try {
    body = (await response.json()) as Envelope<T>;
  } catch {
    throw new SyncError(
      "PARTIAL_GRAPHQL_ERROR",
      "Shopify returned an unreadable response.",
      !write,
      write,
    );
  }
  remember(shop, name, body.extensions);
  if (body.errors?.length) {
    if (body.errors.every((error) => error.extensions?.code === "THROTTLED"))
      throw throttled(
        "Shopify query cost budget was exhausted.",
        throttleWait(body.extensions),
      );
    throw new SyncError(
      "PARTIAL_GRAPHQL_ERROR",
      "Shopify reported a GraphQL error. No partial data is treated as success.",
      false,
      write,
    );
  }
  if (!body.data)
    throw new SyncError(
      "PARTIAL_GRAPHQL_ERROR",
      "Shopify response omitted required data.",
      false,
      write,
    );
  return body.data;
}

/**
 * Whether this store's bucket, as its last answer left it and refilled since, holds
 * under half its maximum: the stock sweeps stop then (WPAS-v2 section 4.6). Unknown
 * means not low.
 */
export function budgetBelowHalf(shopDomain: string, now = Date.now()) {
  const budget = budgets.get(normalizeShop(shopDomain));
  if (!budget || budget.maximumAvailable <= 0) return false;
  const available = Math.min(
    budget.maximumAvailable,
    budget.currentlyAvailable + ((now - budget.at) / 1000) * budget.restoreRate,
  );
  return available < budget.maximumAvailable / 2;
}

/** The requestedQueryCost Shopify last reported for an operation, for contract test T15. */
export function requestedCost(operationName: string) {
  return costs.get(operationName) ?? null;
}

/** Keeps what Shopify said of the shop's bucket, and of this document's cost. */
function remember(
  shop: string,
  name: string,
  extensions: Envelope<unknown>["extensions"],
) {
  const status = extensions?.cost?.throttleStatus;
  const requested = extensions?.cost?.requestedQueryCost;
  if (typeof requested === "number" && requested >= 0)
    costs.set(name, requested);
  if (status && status.restoreRate > 0)
    budgets.set(shop, {
      currentlyAvailable: status.currentlyAvailable,
      maximumAvailable:
        status.maximumAvailable ??
        Math.max(status.currentlyAvailable, status.restoreRate * 20),
      restoreRate: status.restoreRate,
      at: Date.now(),
    });
}
