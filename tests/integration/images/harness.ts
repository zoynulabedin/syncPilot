import prisma from "../../../app/db.server";
import { runProductSchedulerOnce } from "../../../app/services/product-scheduler.server";
import { fake, type FakeMedia, type FakeProduct } from "../products/fake-products";
import { advance, link, productPair, runJobs, settle } from "../products/harness";
import { drainIntake } from "../two-way-fixtures";
import { image, twinOf, withImages } from "./fake-media";

/** The image writes a pass may send, by operation name. */
export const IMAGE_WRITES = new Set([
  "SyncPilotFileReferences",
  "SyncPilotFileDelete",
  "SyncPilotReorderMedia",
  "SyncPilotVariantMediaAttach",
  "SyncPilotVariantMediaDetach",
  "SyncPilotStagedUpload",
]);
/** Image writes, adds included (productUpdate with media), optionally to one store. */
export function imageWrites(shop?: string) {
  return fake.calls.filter(
    (call) =>
      (!shop || call.shop === shop) &&
      (IMAGE_WRITES.has(call.operation) ||
        (call.operation === "SyncPilotProductFields" &&
          Array.isArray(call.variables.media))),
  );
}
export const adds = (shop?: string) =>
  imageWrites(shop).filter((call) => call.operation === "SyncPilotProductFields");
export const named = (operation: string, shop?: string) =>
  fake.calls.filter(
    (call) => call.operation === operation && (!shop || call.shop === shop),
  );

/**
 * Twin products with the same pictures in both stores, linked through the real manual
 * link transaction (store A wins) and settled: the images paired by stamp.
 */
export async function linkedImages(
  clock: { advance: (ms: number) => Promise<void> },
  count = 2,
  fields: { a?: Partial<FakeProduct>; b?: Partial<FakeProduct> } = {},
) {
  const f = await productPair();
  const imagesA = Array.from({ length: count }, (_, index) =>
    image({ alt: `Alt ${index + 1}` }),
  );
  const imagesB = imagesA.map((item) => twinOf(item));
  const a = withImages(f.a, imagesA, fields.a);
  const b = withImages(f.b, imagesB, { handle: a.handle, ...fields.b });
  const linked = await link(f, a, b);
  await settle(clock);
  const row = await prisma.productMapping.findFirstOrThrow({
    where: { workspaceId: f.workspaceId, sourceProductGid: a.id },
  });
  return { f, a, b, link: row, linked };
}

export const mediaRows = (linkId: string) =>
  prisma.mediaLink.findMany({
    where: { productMappingId: linkId },
    orderBy: { id: "asc" },
  });

/** A person changes a product's media in the admin; products/update follows. */
export async function editMedia(
  shop: string,
  product: FakeProduct,
  change: (media: FakeMedia[]) => FakeMedia[],
) {
  await fake.edit(shop, product.id, { media: change([...(product.media ?? [])]) });
}

/** Runs the scheduler and jobs with the clock moving, for polls that wait on time. */
export async function runFor(
  clock: { advance: (ms: number) => Promise<void> },
  ms: number,
  stepMs = 60_000,
) {
  for (let spent = 0; spent < ms; spent += stepMs) {
    await drainIntake();
    await advance(clock, stepMs);
    await runProductSchedulerOnce();
    await runJobs();
  }
}
