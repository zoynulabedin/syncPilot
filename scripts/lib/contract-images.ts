/**
 * Contract case T9 for scripts/devstore-contract.ts (WPAS-v2 section 14), except its
 * delete part (package 7): images. It touches only the script's test product and one
 * second draft product it creates here, and reports what Shopify did; it decides
 * nothing. Requests go through the script's own request function for one shop, so the
 * write gates and that shop's own token still apply. With one store, "another store's
 * image.url" is the same store's URL on another product: the report says so.
 */
import { deflateSync } from "node:zlib";
import {
  FILE_REFERENCES_MUTATION,
  JOB_STATUS_QUERY,
  MEDIA_STATUS_QUERY,
  PRODUCT_FIELDS_MUTATION,
  PRODUCT_MEDIA_QUERY,
  REORDER_MEDIA_MUTATION,
  STAGED_UPLOAD_MUTATION,
  VARIANT_MEDIA_ATTACH_MUTATION,
  VARIANT_MEDIA_DETACH_MUTATION,
} from "../../app/domain/product-operations";
import { PRODUCT_VARIANTS_QUERY } from "../../app/domain/sync-operations";

export type Request = <T>(
  document: string,
  variables: Record<string, unknown>,
) => Promise<T>;
export type T9Deps = {
  /** Fetch for the staged upload's bytes; the global fetch on a real run. */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  wait: (ms: number) => Promise<void>;
  /** products/update deliveries this server received for these products since a time. */
  deliveries: (since: Date, ids: string[]) => Promise<number>;
  now: () => Date;
  /** The productSet create of a second draft product, with files; the script's document. */
  createWithFiles: (input: Record<string, unknown>) => Promise<{
    product: { id: string; variants: { nodes: { id: string }[] } } | null;
    userErrors: { code?: string | null; message: string }[];
  }>;
  /** The app's access scopes on this shop, from the preflight read. */
  scopes: string[];
};

type Media = {
  id: string;
  alt?: string | null;
  status?: string | null;
  mediaErrors?: { code?: string | null }[] | null;
  image?: { url?: string | null; width?: number | null; height?: number | null } | null;
  originalSource?: { fileSize?: number | null } | null;
};
type Errors = { code?: string | null; message: string }[] | undefined;

/** A small solid PNG, so the case needs no image from anywhere else. */
export function solidPng(size = 64, rgb: [number, number, number] = [200, 40, 40]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolour
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(size).fill(rgb).flat())]);
  const pixels = deflateSync(Buffer.concat(Array(size).fill(row)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", pixels),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const codes = (errors: Errors) => (errors ?? []).map((e) => e.code ?? e.message);

/** Polls one image until READY or FAILED, at most `limitMs`. */
async function settle(request: Request, deps: T9Deps, id: string, limitMs = 120_000) {
  const start = deps.now().getTime();
  const seen: string[] = [];
  for (;;) {
    const { nodes } = await request<{ nodes: (Media | null)[] }>(MEDIA_STATUS_QUERY, { ids: [id] });
    const node = nodes?.[0] ?? null;
    if (node?.status && seen.at(-1) !== node.status) seen.push(node.status);
    if (!node || node.status === "READY" || node.status === "FAILED")
      return { node, statuses: seen, ms: deps.now().getTime() - start };
    if (deps.now().getTime() - start > limitMs) return { node, statuses: seen, ms: limitMs };
    await deps.wait(2_000);
  }
}
const mediaOf = async (request: Request, id: string) =>
  (
    await request<{ product: { media: { nodes: Media[] } } | null }>(PRODUCT_MEDIA_QUERY, {
      id,
      first: 50,
      after: null,
    })
  ).product?.media.nodes ?? [];
const variantMedia = async (request: Request, id: string) =>
  (
    await request<{
      product: { variants: { nodes: { id: string; media?: { nodes: { id: string }[] } }[] } } | null;
    }>(PRODUCT_VARIANTS_QUERY, { id, first: 50, after: null })
  ).product?.variants.nodes.map((v) => ({ id: v.id, media: v.media?.nodes[0]?.id ?? null })) ?? [];
const stamp = (node: Media | null | undefined) =>
  node?.image
    ? { width: node.image.width ?? null, height: node.image.height ?? null, fileSize: node.originalSource?.fileSize ?? null }
    : null;

async function addImage(request: Request, product: string, source: string, alt: string) {
  const body = await request<{
    productUpdate: { product?: { media?: { nodes: Media[] } } | null; userErrors?: Errors };
  }>(PRODUCT_FIELDS_MUTATION, {
    product: { id: product },
    media: [{ originalSource: source, alt, mediaContentType: "IMAGE" }],
  });
  return {
    errors: codes(body.productUpdate.userErrors),
    last: body.productUpdate.product?.media?.nodes ?? [],
  };
}

/**
 * T9: the staged upload; an image added from it; another product's image.url as the
 * originalSource of a draft productSet with files, one MediaImage per source attached
 * to the variant, and the filename token in image.url; write_files; media order (zero
 * based, a job); fileUpdate alt, replace and removal, and a refusal before READY;
 * variant images; whether media finishing fires products/update.
 */
export async function caseT9(
  request: Request,
  productId: string,
  variantIds: string[],
  deps: T9Deps,
) {
  const report: Record<string, unknown> = {
    sameStoreSource: true,
    writeFilesScope: deps.scopes.includes("write_files"),
    created: [] as string[],
  };
  const bytes = solidPng();
  // 1. The staged upload, with PUT and the target's parameters as headers.
  const staged = await request<{
    stagedUploadsCreate: {
      stagedTargets?: { url: string; resourceUrl: string; parameters: { name: string; value: string }[] }[];
      userErrors?: Errors;
    };
  }>(STAGED_UPLOAD_MUTATION, {
    input: [{ resource: "IMAGE", filename: "syncpilot-t9.png", mimeType: "image/png", httpMethod: "PUT", fileSize: String(bytes.length) }],
  });
  const target = staged.stagedUploadsCreate.stagedTargets?.[0];
  report.staged = {
    errors: codes(staged.stagedUploadsCreate.userErrors),
    parameters: target?.parameters.map((p) => p.name) ?? [],
  };
  if (!target) return { status: "FAIL" as const, report };
  const put = await deps.fetch(target.url, {
    method: "PUT",
    headers: { "Content-Type": "image/png", ...Object.fromEntries(target.parameters.map((p) => [p.name, p.value])) },
    body: bytes,
  });
  (report.staged as Record<string, unknown>).putStatus = put.status;
  // 2. An image added from the staged upload; whether its finishing fires products/update.
  const since = deps.now();
  const first = await addImage(request, productId, target.resourceUrl, "T9 one");
  const firstId = first.last.at(-1)?.id;
  // A fileUpdate before READY: the refusal code (5.4 treats it as temporary).
  const early = firstId
    ? await request<{ fileUpdate: { userErrors?: Errors } }>(FILE_REFERENCES_MUTATION, {
        files: [{ id: firstId, alt: "T9 early" }],
      })
    : null;
  const ready = firstId ? await settle(request, deps, firstId) : null;
  await deps.wait(30_000);
  report.added = {
    errors: first.errors,
    statuses: ready?.statuses,
    ms: ready?.ms,
    stamp: stamp(ready?.node),
    url: ready?.node?.image?.url ?? null,
    earlyRefusal: codes(early?.fileUpdate.userErrors),
    deliveriesWhileProcessing: await deps.deliveries(since, [productId]),
  };
  const url = ready?.node?.image?.url;
  if (!firstId || !url) return { status: "FAIL" as const, report };
  // 3. Another product's image.url, on a draft created with files and the variant's file.
  const ext = new URL(url).pathname.split(".").pop() ?? "png";
  const file = {
    originalSource: url,
    contentType: "IMAGE",
    alt: "T9 copy",
    filename: `spm-t9test0-1.${ext}`,
    duplicateResolutionMode: "APPEND_UUID",
  };
  const created = await deps.createWithFiles({
    title: `SyncPilot T9 ${deps.now().toISOString()}`,
    status: "DRAFT",
    productOptions: [{ name: "Size", position: 1, values: [{ name: "One" }] }],
    files: [file],
    variants: [{ optionValues: [{ optionName: "Size", name: "One" }], position: 1, price: "1.00", file }],
  });
  const copy = created.product?.id;
  if (copy) (report.created as string[]).push(copy);
  const copyMedia = copy ? await mediaOf(request, copy) : [];
  const copied = copyMedia[0] ? await settle(request, deps, copyMedia[0].id) : null;
  const copyVariants = copy ? await variantMedia(request, copy) : [];
  report.productSetFiles = {
    errors: codes(created.userErrors),
    mediaImages: copyMedia.filter((m) => m.id.includes("MediaImage")).length,
    variantAttached: copyVariants[0]?.media === copyMedia[0]?.id,
    filenameToken: !!copied?.node?.image?.url?.includes("spm-t9test0"),
    sameStamp: JSON.stringify(stamp(copied?.node)) === JSON.stringify(stamp(ready?.node)),
    status: copied?.node?.status ?? null,
  };
  // 4. A second image on the test product, then media order: move the last to 0.
  const second = await addImage(request, productId, url, "T9 two");
  const secondId = second.last.at(-1)?.id;
  if (secondId) await settle(request, deps, secondId);
  const beforeOrder = (await mediaOf(request, productId)).map((m) => m.id);
  const moved = beforeOrder.at(-1)!;
  const reorder = await request<{
    productReorderMedia: { job?: { id: string; done: boolean } | null; mediaUserErrors?: Errors };
  }>(REORDER_MEDIA_MUTATION, { id: productId, moves: [{ id: moved, newPosition: "0" }] });
  let done = reorder.productReorderMedia.job?.done ?? false;
  const jobStart = deps.now().getTime();
  while (!done && reorder.productReorderMedia.job && deps.now().getTime() - jobStart < 60_000) {
    await deps.wait(1_000);
    done =
      (await request<{ job: { done: boolean } | null }>(JOB_STATUS_QUERY, { id: reorder.productReorderMedia.job.id })).job
        ?.done ?? true;
  }
  const afterOrder = (await mediaOf(request, productId)).map((m) => m.id);
  report.order = {
    errors: codes(reorder.productReorderMedia.mediaUserErrors),
    jobReturned: !!reorder.productReorderMedia.job,
    doneAtOnce: reorder.productReorderMedia.job?.done ?? null,
    done,
    zeroBased: afterOrder[0] === moved,
  };
  // 5. fileUpdate: alt, replace (same id?), then the variant image, then removal.
  const alt = await request<{ fileUpdate: { files?: Media[] | null; userErrors?: Errors } }>(
    FILE_REFERENCES_MUTATION,
    { files: [{ id: firstId, alt: "T9 alt" }] },
  );
  const replace = await request<{ fileUpdate: { files?: { id: string }[] | null; userErrors?: Errors } }>(
    FILE_REFERENCES_MUTATION,
    { files: [{ id: firstId, originalSource: url }] },
  );
  const replaced = await settle(request, deps, firstId);
  report.fileUpdate = {
    altErrors: codes(alt.fileUpdate.userErrors),
    altInResponse: alt.fileUpdate.files?.[0]?.alt ?? null,
    replaceErrors: codes(replace.fileUpdate.userErrors),
    replaceKeptId: replace.fileUpdate.files?.[0]?.id === firstId,
    replaceStatuses: replaced.statuses,
  };
  const variant = variantIds[0];
  const attach = await request<{ productVariantAppendMedia: { userErrors?: Errors } }>(VARIANT_MEDIA_ATTACH_MUTATION, {
    productId,
    variantMedia: [{ variantId: variant, mediaIds: [firstId] }],
  });
  const attached = (await variantMedia(request, productId)).find((v) => v.id === variant)?.media;
  const again = secondId
    ? await request<{ productVariantAppendMedia: { userErrors?: Errors } }>(VARIANT_MEDIA_ATTACH_MUTATION, {
        productId,
        variantMedia: [{ variantId: variant, mediaIds: [secondId] }],
      })
    : null;
  const detach = await request<{ productVariantDetachMedia: { userErrors?: Errors } }>(VARIANT_MEDIA_DETACH_MUTATION, {
    productId,
    variantMedia: [{ variantId: variant, mediaIds: [attached ?? firstId] }],
  });
  const remove = await request<{ fileUpdate: { userErrors?: Errors } }>(FILE_REFERENCES_MUTATION, {
    files: [{ id: firstId, referencesToRemove: [productId] }],
  });
  const left = (await mediaOf(request, productId)).map((m) => m.id);
  report.variantImage = {
    attachErrors: codes(attach.productVariantAppendMedia.userErrors),
    attached: attached === firstId,
    secondAppendErrors: codes(again?.productVariantAppendMedia.userErrors),
    detachErrors: codes(detach.productVariantDetachMedia.userErrors),
  };
  report.removal = {
    errors: codes(remove.fileUpdate.userErrors),
    removedFromProduct: !left.includes(firstId),
  };
  return { status: "RECORDED" as const, report };
}
