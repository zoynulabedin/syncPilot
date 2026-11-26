import { randomUUID } from "node:crypto";
import prisma from "../../app/db.server";
import { runIntakeOnce } from "../../app/services/intake.server";

export const gid = (kind: string, id: number | string) =>
  `gid://shopify/${kind}/${id}`;

/** Two paired, connected stores and their pair's automation row, written directly. */
export async function syncingPair(status: string | null = "ON") {
  const key = randomUUID().replaceAll("-", "").slice(0, 12);
  const a = `twoway-a-${key}.myshopify.com`,
    b = `twoway-b-${key}.myshopify.com`;
  const workspace = await prisma.workspace.create({
    data: { name: "Two-way fixture" },
  });
  await prisma.shopConnection.createMany({
    data: [a, b].map((shopDomain) => ({
      shopDomain,
      workspaceId: workspace.id,
      currency: "USD",
    })),
  });
  await prisma.workspaceMember.createMany({
    data: [
      {
        workspaceId: workspace.id,
        shopDomain: a,
        userId: "101",
        role: "OWNER",
      },
      {
        workspaceId: workspace.id,
        shopDomain: b,
        userId: "202",
        role: "OWNER",
      },
    ],
  });
  const pair = await prisma.storePair.create({
    data: {
      workspaceId: workspace.id,
      sourceShop: a,
      targetShop: b,
      requestId: `twoway-${key}`,
    },
  });
  const automation = status
    ? await prisma.pairAutomation.create({
        data: {
          workspaceId: workspace.id,
          storePairId: pair.id,
          status,
          limits: {},
        },
      })
    : null;
  return { a, b, workspaceId: workspace.id, pair, automation, key };
}
export type Pair = Awaited<ReturnType<typeof syncingPair>>;

let numbers = 1000;
/** A link of products n (store A) and n + 500000 (store B), each with one variant. */
export async function linkedProduct(
  f: Pair,
  options: {
    linkSides?: boolean;
    state?: string;
    variants?: number;
    oneGid?: boolean;
  } = {},
) {
  const n = ++numbers;
  const productA = gid("Product", n),
    productB = gid("Product", n + 500_000);
  const link = await prisma.productMapping.create({
    data: {
      workspaceId: f.workspaceId,
      sourceShopDomain: f.a,
      sourceProductGid: productA,
      targetShopDomain: f.b,
      targetProductGid: options.oneGid ? null : productB,
      linkKey: randomUUID(),
      state: options.state ?? "ACTIVE",
      verifiedAt: new Date(),
    },
  });
  if (options.linkSides ?? true)
    await prisma.linkSide.createMany({
      data: [
        { productMappingId: link.id, side: "A", shopDomain: f.a },
        { productMappingId: link.id, side: "B", shopDomain: f.b },
      ],
    });
  const variants = [];
  for (let v = 0; v < (options.variants ?? 1); v++) {
    const id = n * 10 + v;
    variants.push(
      await prisma.variantMapping.create({
        data: {
          workspaceId: f.workspaceId,
          sourceShopDomain: f.a,
          sourceVariantGid: gid("ProductVariant", id),
          sourceInventoryGid: gid("InventoryItem", id),
          targetShopDomain: f.b,
          targetVariantGid: gid("ProductVariant", id + 5_000_000),
          targetInventoryGid: gid("InventoryItem", id + 5_000_000),
          productMappingId: link.id,
          verifiedAt: new Date(),
        },
      }),
    );
  }
  return { link, productA, productB, variants };
}

export async function mappedLocation(f: Pair) {
  const n = ++numbers;
  return prisma.locationMapping.create({
    data: {
      workspaceId: f.workspaceId,
      sourceShopDomain: f.a,
      sourceLocationGid: gid("Location", n),
      targetShopDomain: f.b,
      targetLocationGid: gid("Location", n + 500_000),
      verifiedAt: new Date(),
    },
  });
}

/** An ACTIVE key for one variant row at one location row, with both sides. */
export async function stockKey(
  f: Pair,
  variant: Awaited<ReturnType<typeof linkedProduct>>["variants"][number],
  location: Awaited<ReturnType<typeof mappedLocation>>,
  state = "ACTIVE",
) {
  return prisma.stockKey.create({
    data: {
      workspaceId: f.workspaceId,
      storePairId: f.pair.id,
      variantMappingId: variant.id,
      locationMappingId: location.id,
      state,
      agreed: 10,
      sides: {
        create: [
          {
            side: "A",
            shopDomain: f.a,
            itemGid: variant.sourceInventoryGid!,
            locationGid: location.sourceLocationGid,
            seen: 10,
          },
          {
            side: "B",
            shopDomain: f.b,
            itemGid: variant.targetInventoryGid!,
            locationGid: location.targetLocationGid,
            seen: 10,
          },
        ],
      },
    },
    include: { sides: true },
  });
}

/** A received delivery as the routes store it: no body, only what intake reads. */
export function delivery(
  shopDomain: string,
  topic: string,
  fields: {
    resourceId?: string;
    locationGid?: string;
    signedUpdatedAt?: Date;
    catalogHash?: string | null;
    stockHash?: string | null;
  } = {},
) {
  return prisma.webhookEvent.create({
    data: {
      shopDomain,
      deliveryId: randomUUID(),
      topic,
      status: "RECEIVED",
      ...fields,
    },
  });
}

/** Runs intake until nothing is left. */
export async function drainIntake() {
  for (let round = 0; round < 1000; round++)
    if (!(await runIntakeOnce()).processed) return;
  throw new Error("Intake never drained");
}
