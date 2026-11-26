/**
 * What the dashboard's readers return, for the route and page tests. The readers
 * themselves are tested on real PostgreSQL in tests/integration/dashboard-needs-a-look.
 */
export const shop = "dash-a.myshopify.com";
export const partner = "dash-b.myshopify.com";
export const pair = { A: shop, B: partner };

export const rows = [
  {
    id: "c-held",
    code: "HELD_LARGE",
    words: "Large change held",
    subject: "Blue mug · MUG-1 · Main",
    store: shop,
    detail: `${shop} moved by -60 to 40; both stores agreed on 100.`,
    at: "2026-11-26T08:00:00.000Z",
    actions: [
      {
        intent: "stock-accept",
        label: "Accept",
        fields: { keyId: "k1", side: "A" },
      },
      {
        intent: "stock-reject",
        label: "Reject: put it back",
        fields: { keyId: "k1", side: "A" },
      },
      {
        intent: "stock-set-both",
        label: "Set both to",
        fields: { keyId: "k1" },
        quantity: 40,
      },
    ],
    held: { keyId: "k1", side: "A" },
  },
  {
    id: "c-held-2",
    code: "HELD_LARGE",
    words: "Large change held",
    subject: "Red mug · MUG-2 · Main",
    store: shop,
    detail: null,
    at: null,
    actions: [],
    held: { keyId: "k2", side: "A" },
  },
  {
    id: "hold:NEW_PRODUCTS:B",
    code: "GUARD_HOLD",
    words: "Changes of one kind held: new products",
    subject: `60 new products from ${partner}`,
    store: partner,
    detail: "The limit is 50.",
    at: null,
    actions: [
      {
        intent: "guard-let-through",
        label: "Let these through",
        fields: { kind: "NEW_PRODUCTS", side: "B" },
      },
      {
        intent: "guard-ignore",
        label: "Ignore: do not copy them",
        fields: { kind: "NEW_PRODUCTS", side: "B" },
      },
    ],
    note: "Leave it stopped: do nothing, and the held changes keep waiting.",
  },
  {
    id: "c-sku",
    code: "SKU_AMBIGUOUS",
    words: "Same SKU in several places",
    subject: "Green mug",
    store: shop,
    detail: "SKU MUG-3 is already used more than once.",
    at: "2026-11-26T08:00:00.000Z",
    actions: [
      {
        intent: "copy-hold",
        label: "Copy anyway",
        fields: { conflictId: "c-sku", action: "COPY_ANYWAY" },
      },
    ],
    link: { href: "/app/mappings", label: "Link by hand" },
  },
  {
    id: "c-unknown",
    code: "PRODUCT_DELETE_WAITING",
    words: "Product delete waiting",
    subject: "Old mug",
    store: null,
    detail: "A row a later package adds",
    at: null,
    actions: [],
  },
  {
    id: "c-ambiguous",
    code: "STOCK_AMBIGUOUS",
    words: "Write unresolved",
    subject: "Blue mug · MUG-1 · Main",
    store: partner,
    detail: "A write of 10 to 7 has no known outcome.",
    at: null,
    actions: [
      {
        intent: "stock-landed",
        label: "Landed",
        fields: { keyId: "k1", side: "B" },
      },
    ],
    link: {
      href: `https://${partner}/admin/products/1/variants/2`,
      label: "Inventory history",
      external: true,
    },
  },
];

export const dashboard = (overrides: Record<string, unknown> = {}) => ({
  paired: true,
  canManage: true,
  observedNow: Date.now(),
  pair,
  automation: {
    status: "ON",
    pausedFrom: null,
    pauseReason: null,
    needsRebaseline: false,
    stockStop: null,
    targetMode: "MIRROR",
    originSide: "A",
    deleteAtoB: false,
    deleteBtoA: false,
    lastManual: "Last manual sync: finished at 14:10, 12 changed, 1 failed",
  },
  status: {
    line: "On, syncing both ways, deletes off",
    tone: "success",
    row: "ON",
  },
  switches: [
    { label: "Writes", on: true },
    { label: "Stock writes", on: true },
    { label: "Automatic", on: false },
    { label: "Deletes", on: false },
  ],
  copy: {
    runId: "run-1",
    status: "COMPLETED",
    line: "First copy finished: 1,250 of 1,300 copied, 50 failed, 12 excluded",
    counts: {},
    retryFailed: true,
  },
  needsALook: { rows, total: rows.length, truncated: false },
  health: {
    worker: { fresh: true, seenAt: "2026-11-26T08:00:00.000Z" },
    waiting: { products: 2, stock: 3 },
    stores: [
      {
        side: "A",
        shop,
        connected: "CONNECTED",
        state: "OK",
        lastOkAt: null,
        lastWriteAt: null,
        sweeps: { stock: null, stockChanged: null, products: null },
      },
      {
        side: "B",
        shop: partner,
        connected: "CONNECTED",
        state: "BACKOFF",
        lastOkAt: "2026-11-26T08:02:00.000Z",
        lastWriteAt: "2026-11-26T08:00:00.000Z",
        sweeps: { stock: null, stockChanged: null, products: null },
      },
    ],
    nightly: null,
  },
  today: {
    since: "2026-11-25T18:00:00.000Z",
    directions: [
      {
        label: `${shop} → ${partner}`,
        copied: 4,
        updated: 3,
        deleted: 0,
        stock: 9,
        overwritten: 1,
        failed: 0,
      },
      {
        label: `${partner} → ${shop}`,
        copied: 0,
        updated: 1,
        deleted: 0,
        stock: 2,
        overwritten: 0,
        failed: 1,
      },
    ],
    failedProductJobs: 1,
  },
  waitingToDelete: [
    {
      linkId: "l9",
      title: "Old mug",
      deletedIn: partner,
      deletesIn: shop,
      dueAt: "2026-11-26T08:10:00.000Z",
      canKeep: true,
    },
  ],
  recentErrors: [
    {
      id: "job-1",
      operation: "PRODUCT_PASS",
      status: "DEAD_LETTER",
      lastError: "Throttled",
      updatedAt: "2026-11-26T08:00:00.000Z",
    },
  ],
  openWrites: [],
  ...overrides,
});

export const overview = (extra: Record<string, unknown> = {}) => ({
  shop,
  workspace: { id: "w1", name: "Pair" },
  canManage: true,
  stores: [],
  counts: {
    products: 0,
    variants: 0,
    inventory: 0,
    mappings: 0,
    jobs: 0,
    failedJobs: 0,
    conflicts: 0,
    webhooks: 0,
  },
  recentJobs: [],
  recentAudit: [],
  heartbeats: [],
  writesEnabled: false,
  copy: null,
  workerHealthy: true,
  dashboard: dashboard(),
  ...extra,
});

export const overwritten = {
  canManage: true,
  pair,
  pages: { page: 1, pageSize: 50, total: 1 },
  rows: [
    {
      id: "o1",
      title: "Blue mug",
      field: "title",
      valueA: "Blue mug",
      valueB: "Navy mug",
      timeA: "2026-11-26T04:00:00.000Z",
      timeB: "2026-11-26T03:00:00.000Z",
      winner: shop,
      landed: "Yes",
      how: "Newest wins",
      at: "2026-11-26T04:00:01.000Z",
    },
  ],
};

export const links = {
  canManage: true,
  pair,
  state: "",
  states: [{ state: "ACTIVE", count: 1 }],
  pages: { page: 1, pageSize: 50, total: 2 },
  rows: [
    {
      id: "l1",
      title: "Blue mug",
      state: "ACTIVE",
      reason: null,
      gidA: "gid://shopify/Product/1",
      gidB: "gid://shopify/Product/2",
      syncing: true,
      stoppable: true,
      values: [{ field: "vendor", A: "Acme", B: "Acme Ltd" }],
    },
    {
      id: "l2",
      title: "Old mug",
      state: "UNLINKED",
      reason: "TURNED_OFF",
      gidA: "gid://shopify/Product/3",
      gidB: "gid://shopify/Product/4",
      syncing: false,
      stoppable: false,
      values: [],
    },
  ],
};

export const stock = {
  canManage: true,
  pair,
  state: "",
  pages: { page: 1, pageSize: 50, total: 1 },
  rows: [
    {
      id: "k1",
      label: "Blue mug · MUG-1 · Main",
      state: "ACTIVE",
      agreed: 10,
      oversold: false,
      sides: [
        {
          side: "A",
          status: "OK",
          seen: 12,
          drift: 2,
          readAt: null,
          wroteAt: null,
        },
        {
          side: "B",
          status: "UNTRACKED",
          seen: null,
          drift: null,
          readAt: null,
          wroteAt: null,
        },
      ],
    },
  ],
  log: [],
  logKey: null,
};
