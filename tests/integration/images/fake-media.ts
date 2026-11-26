import { SyncError } from "../../../app/domain/sync";
import { imageTransport } from "../../../app/services/image-pass.server";
import {
  fake,
  type Call,
  type FakeMedia,
  type FakeProduct,
} from "../products/fake-products";

/**
 * The media side of the product fake (package 6), installed as an extension: each
 * store's images with their own processing, stamps (width, height, file size) carried
 * in the CDN URL so a copy from it has the same stamp, the reorder job, variant images,
 * fileUpdate and fileDelete, the staged upload, and faults: a lost request or response,
 * userErrors on the next call of an operation, an image that never becomes READY, a
 * failed download.
 */

let numbers = 9_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const stampUrl = (w: number, h: number, size: number, n: number) =>
  `https://cdn.test/files/${w}x${h}-${size}-${n}.jpg`;
function stampOfUrl(url: string) {
  const match = /(\d+)x(\d+)-(\d+)/.exec(url);
  if (!match) return null;
  return { width: +match[1], height: +match[2], fileSize: +match[3] };
}

type Job = { id: string; shop: string; product: string; order: string[]; doneAt: number };
export const media = {
  /** A new or replaced image becomes READY this long after it is added. */
  processMs: 5_000,
  /** The next images added or replaced never become READY. */
  stuckNext: 0,
  /** The next images added from a CDN URL fail with IMAGE_DOWNLOAD_FAILURE. */
  failDownloadNext: 0,
  /** userErrors to return from the next call of an operation, in order. */
  errors: new Map<string, { code: string; message: string }[]>(),
  /** Faults on the next call of an operation: the request or its response is lost. */
  faults: new Map<string, ("lostRequest" | "lostResponse")[]>(),
  /** A reorder job is done this long after it starts; until then the old order shows. */
  reorderMs: 0,
  jobs: new Map<string, Job>(),
  staged: new Map<string, string>(),
  uploads: [] as { url: string; method: string }[],
  stuck: new Set<string>(),
  reset() {
    this.processMs = 5_000;
    this.stuckNext = 0;
    this.failDownloadNext = 0;
    this.errors.clear();
    this.faults.clear();
    this.reorderMs = 0;
    this.jobs.clear();
    this.staged.clear();
    this.uploads = [];
    this.stuck.clear();
  },
  error(operation: string, code: string, message = `Refused: ${code}`) {
    this.errors.set(operation, [...(this.errors.get(operation) ?? []), { code, message }]);
  },
  fault(operation: string, fault: "lostRequest" | "lostResponse") {
    this.faults.set(operation, [...(this.faults.get(operation) ?? []), fault]);
  },
};

/** A READY image, its stamp in its URL. */
export function image(fields: Partial<FakeMedia> = {}): FakeMedia {
  const n = ++numbers;
  const width = fields.width ?? 800,
    height = fields.height ?? 600,
    fileSize = fields.fileSize ?? 10_000 + n;
  return {
    id: `gid://shopify/MediaImage/${n}`,
    alt: "",
    type: "IMAGE",
    status: "READY",
    createdAt: fake.time - 60_000,
    readyAt: fake.time - 60_000,
    width,
    height,
    fileSize,
    url: stampUrl(width, height, fileSize, n),
    ...fields,
  };
}
/** The same picture as another store's image: same stamp, its own id and URL. */
export const twinOf = (source: FakeMedia, fields: Partial<FakeMedia> = {}) =>
  image({ width: source.width, height: source.height, fileSize: source.fileSize, alt: source.alt, ...fields });
export const video = (fields: Partial<FakeMedia> = {}) =>
  image({ type: "VIDEO", id: `gid://shopify/Video/${++numbers}`, ...fields });

const statusOf = (item: FakeMedia) => {
  if (item.status === "PROCESSING" && !media.stuck.has(item.id) && fake.time >= item.readyAt)
    item.status = "READY";
  return item.status;
};
export function mediaNode(item: FakeMedia) {
  const status = statusOf(item);
  const ready = status === "READY" && item.type === "IMAGE";
  return {
    id: item.id,
    alt: item.alt,
    mediaContentType: item.type,
    status,
    mediaErrors: item.error ? [{ code: item.error, details: null, message: item.error }] : [],
    createdAt: iso(item.createdAt),
    updatedAt: iso(item.createdAt),
    fileStatus: status,
    fileErrors: [],
    image: ready ? { url: item.url, width: item.width, height: item.height, altText: item.alt } : null,
    mimeType: "image/jpeg",
    originalSource: { fileSize: item.fileSize },
  };
}

function settleJobs() {
  for (const [id, job] of media.jobs) {
    if (fake.time < job.doneAt) continue;
    const product = fake.get(job.shop, job.product);
    if (product?.media) {
      const byId = new Map(product.media.map((item) => [item.id, item]));
      product.media = job.order.map((gid) => byId.get(gid)!).filter(Boolean);
    }
    media.jobs.delete(id);
  }
}
const productOfMedia = (store: Map<string, FakeProduct>, id: string) =>
  [...store.values()].find((product) => product.media?.some((item) => item.id === id));
const touch = async (shop: string, product: FakeProduct) => {
  product.updatedAt = fake.tick();
  if (fake.echo) await fake.deliver(shop, product);
};
function nextFault(operation: string) {
  const fault = media.faults.get(operation)?.shift();
  if (fault === "lostRequest")
    throw new SyncError("UNKNOWN_OUTCOME", "The mutation outcome is uncertain.", false, true);
  return fault;
}
const lost = () => {
  throw new SyncError("UNKNOWN_OUTCOME", "The mutation outcome is uncertain.", false, true);
};
const userErrors = (operation: string) => {
  const error = media.errors.get(operation)?.shift();
  return error ? [{ code: error.code, field: ["files"], message: error.message }] : null;
};

function addImage(shop: string, product: FakeProduct, source: string, alt: string) {
  const staged = media.staged.get(source);
  const stamp = stampOfUrl(staged ?? source);
  const n = ++numbers;
  const failed = !staged && media.failDownloadNext > 0;
  if (failed) media.failDownloadNext--;
  const item: FakeMedia = {
    id: `gid://shopify/MediaImage/${n}`,
    alt,
    type: "IMAGE",
    status: failed ? "FAILED" : "PROCESSING",
    createdAt: fake.time,
    readyAt: fake.time + media.processMs,
    width: stamp?.width ?? 1,
    height: stamp?.height ?? 1,
    fileSize: stamp?.fileSize ?? 1,
    url: stampUrl(stamp?.width ?? 1, stamp?.height ?? 1, stamp?.fileSize ?? 1, n),
    ...(failed ? { error: "IMAGE_DOWNLOAD_FAILURE" } : {}),
  };
  if (media.stuckNext > 0) {
    media.stuckNext--;
    media.stuck.add(item.id);
  }
  product.media = [...(product.media ?? []), item];
  fake.owner.set(item.id, shop);
  return item;
}

/** Answers the media operations; anything else goes on to the product fake. */
export async function mediaExtension(call: Call, store: Map<string, FakeProduct>) {
  const { shop, operation, variables } = call;
  settleJobs();
  switch (operation) {
    case "SyncPilotProductMedia": {
      const product = store.get(String(variables.id));
      if (!product) return { product: null };
      return {
        product: {
          id: product.id,
          media: {
            nodes: (product.media ?? []).map(mediaNode),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    }
    case "SyncPilotProductVariants": {
      const product = store.get(String(variables.id));
      if (!product) return { product: null };
      return {
        product: {
          id: product.id,
          variants: {
            nodes: product.variants.map((variant) => ({
              id: variant.id,
              updatedAt: iso(variant.updatedAt ?? product.updatedAt),
              selectedOptions: [{ name: "Size", value: variant.size }],
              media: { nodes: variant.media ? [{ id: variant.media }] : [] },
              inventoryItem: { id: variant.item, tracked: true },
            })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    }
    case "SyncPilotMediaStatus":
      return {
        nodes: (variables.ids as string[]).map((id) => {
          const product = productOfMedia(store, id);
          const item = product?.media?.find((m) => m.id === id);
          return item ? mediaNode(item) : null;
        }),
      };
    case "SyncPilotJobStatus": {
      const id = String(variables.id);
      return { job: { id, done: !media.jobs.has(id) } };
    }
    case "SyncPilotProductFields": {
      const list = variables.media as { originalSource: string; alt: string }[] | undefined;
      if (!list?.length) return undefined;
      const fault = nextFault("addImage");
      const product = store.get(String((variables.product as { id: string }).id));
      if (!product)
        return { productUpdate: { product: null, userErrors: [{ field: ["id"], message: "Product does not exist" }] } };
      const errors = userErrors("addImage");
      if (errors) return { productUpdate: { product: null, userErrors: errors } };
      for (const entry of list) addImage(shop, product, entry.originalSource, entry.alt);
      await touch(shop, product);
      if (fault === "lostResponse") lost();
      return {
        productUpdate: {
          product: {
            ...fake.node(product),
            media: { nodes: (product.media ?? []).slice(-5).map(mediaNode) },
          },
          userErrors: [],
        },
      };
    }
    case "SyncPilotFileReferences": {
      const fault = nextFault(operation);
      const errors = userErrors(operation);
      if (errors) return { fileUpdate: { files: null, userErrors: errors } };
      const files = variables.files as {
        id: string;
        alt?: string;
        originalSource?: string;
        referencesToRemove?: string[];
      }[];
      const touched = new Set<FakeProduct>();
      const answer = [];
      for (const file of files) {
        const product = productOfMedia(store, file.id);
        const item = product?.media?.find((m) => m.id === file.id);
        if (!product || !item) continue;
        if (item.status === "FAILED")
          return {
            fileUpdate: {
              files: null,
              userErrors: [{ code: "INVALID_FAILED_MEDIA_STATE", field: ["files"], message: "File cannot be updated in a failed state." }],
            },
          };
        if (file.alt !== undefined) item.alt = file.alt;
        if (file.originalSource) {
          const stamp = stampOfUrl(file.originalSource);
          if (stamp) Object.assign(item, stamp);
          item.status = "PROCESSING";
          item.readyAt = fake.time + media.processMs;
          if (media.stuckNext > 0) {
            media.stuckNext--;
            media.stuck.add(item.id);
          }
        }
        if (file.referencesToRemove?.includes(product.id)) {
          product.media = product.media!.filter((m) => m.id !== item.id);
          for (const variant of product.variants)
            if (variant.media === item.id) variant.media = null;
        }
        touched.add(product);
        answer.push({ id: item.id, fileStatus: statusOf(item), alt: item.alt });
      }
      for (const product of touched) await touch(shop, product);
      if (fault === "lostResponse") lost();
      return { fileUpdate: { files: answer, userErrors: [] } };
    }
    case "SyncPilotFileDelete": {
      const fault = nextFault(operation);
      const ids = variables.fileIds as string[];
      for (const id of ids) {
        const product = productOfMedia(store, id);
        if (!product) continue;
        product.media = product.media!.filter((m) => m.id !== id);
        await touch(shop, product);
      }
      if (fault === "lostResponse") lost();
      return { fileDelete: { deletedFileIds: ids, userErrors: [] } };
    }
    case "SyncPilotReorderMedia": {
      const fault = nextFault(operation);
      const product = store.get(String(variables.id))!;
      const errors = userErrors(operation);
      if (errors) return { productReorderMedia: { job: null, mediaUserErrors: errors } };
      const order = (product.media ?? []).map((m) => m.id);
      for (const move of variables.moves as { id: string; newPosition: string }[]) {
        const from = order.indexOf(move.id);
        order.splice(from, 1);
        order.splice(Math.min(Number(move.newPosition), order.length), 0, move.id);
      }
      const id = `gid://shopify/Job/${++numbers}`;
      media.jobs.set(id, { id, shop, product: product.id, order, doneAt: fake.time + media.reorderMs });
      settleJobs();
      await touch(shop, product);
      if (fault === "lostResponse") lost();
      return { productReorderMedia: { job: { id, done: !media.jobs.has(id) }, mediaUserErrors: [] } };
    }
    case "SyncPilotVariantMediaAttach":
    case "SyncPilotVariantMediaDetach": {
      const fault = nextFault(operation);
      const product = store.get(String(variables.productId))!;
      const errors = userErrors(operation);
      const key = operation === "SyncPilotVariantMediaAttach" ? "productVariantAppendMedia" : "productVariantDetachMedia";
      if (errors) return { [key]: { productVariants: null, userErrors: errors } };
      for (const entry of variables.variantMedia as { variantId: string; mediaIds: string[] }[]) {
        const variant = product.variants.find((v) => v.id === entry.variantId)!;
        if (key === "productVariantAppendMedia") {
          if (variant.media)
            return { [key]: { productVariants: null, userErrors: [{ code: "PRODUCT_VARIANT_ALREADY_HAS_MEDIA", field: ["variantMedia"], message: "The variant already has media." }] } };
          variant.media = entry.mediaIds[0];
        } else variant.media = null;
        variant.updatedAt = fake.tick();
      }
      await touch(shop, product);
      if (fault === "lostResponse") lost();
      return { [key]: { productVariants: [], userErrors: [] } };
    }
    case "SyncPilotStagedUpload": {
      const n = ++numbers;
      return {
        stagedUploadsCreate: {
          stagedTargets: [
            {
              url: `https://staged.test/upload/${n}`,
              resourceUrl: `https://staged.test/resource/${n}`,
              parameters: [{ name: "x-goog-meta", value: "1" }],
            },
          ],
          userErrors: [],
        },
      };
    }
  }
  return undefined;
}

/** Installs the media extension on the product fake, once, and the fake CDN. */
export function installMedia() {
  if (!fake.extensions.includes(mediaExtension)) fake.extensions.push(mediaExtension);
  imageTransport.fetch = async (url, init) => {
    media.uploads.push({ url, method: init?.method ?? "GET" });
    if ((init?.method ?? "GET") === "GET") return new Response(url, { status: 200, headers: { "content-type": "image/jpeg" } });
    const n = /upload\/(\d+)/.exec(url)?.[1];
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init?.body ?? "");
    media.staged.set(`https://staged.test/resource/${n}`, body);
    return new Response(null, { status: 200 });
  };
}

/** Image writes that named an image or product of another store than the one called. */
export function crossedMedia() {
  return fake.calls.filter((call) => {
    const ids: unknown[] = [
      ...(((call.variables.files as { id: string }[] | undefined) ?? []).map((f) => f.id)),
      ...((call.variables.fileIds as string[] | undefined) ?? []),
      call.variables.productId,
      ...((call.variables.variantMedia as { mediaIds: string[] }[] | undefined) ?? []).flatMap((v) => v.mediaIds),
    ];
    return ids.some((id) => typeof id === "string" && fake.owner.has(id) && fake.owner.get(id) !== call.shop);
  });
}

/** A product in a store with these images; each image is owned by that store. */
export function withImages(shop: string, images: FakeMedia[], fields: Partial<FakeProduct> = {}) {
  const product = fake.product(shop, { media: images, ...fields });
  for (const item of images) fake.owner.set(item.id, shop);
  return product;
}
