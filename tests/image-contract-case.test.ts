import { describe, expect, it } from "vitest";
import {
  caseT9,
  solidPng,
  type Request,
} from "../scripts/lib/contract-images";

/**
 * A development store's images as T9 asks about them: a staged upload, images that
 * process, productSet with files and a variant file, a reorder job, fileUpdate and
 * variant images. T9 records what it finds; it decides nothing.
 */
function store() {
  type Image = { id: string; alt: string; url: string; status: string; polls: number };
  const products = new Map<string, { media: Image[]; variants: { id: string; media: string | null }[] }>();
  products.set("gid://shopify/Product/1", {
    media: [],
    variants: [{ id: "gid://shopify/ProductVariant/1", media: null }],
  });
  let n = 0;
  const jobs = new Map<string, number>();
  const calls: { document: string; variables: Record<string, unknown> }[] = [];
  const find = (id: string) => {
    for (const product of products.values()) {
      const image = product.media.find((m) => m.id === id);
      if (image) return image;
    }
  };
  const node = (image: Image) => ({
    id: image.id,
    alt: image.alt,
    status: image.status,
    image: image.status === "READY" ? { url: image.url, width: 64, height: 64 } : null,
    originalSource: { fileSize: 300 },
  });
  const request: Request = async <T>(document: string, variables: Record<string, unknown>) => {
    calls.push({ document, variables });
    const name = /(?:query|mutation)\s+(\w+)/.exec(document)?.[1];
    const answer = (value: unknown) => value as T;
    switch (name) {
      case "SyncPilotStagedUpload":
        return answer({
          stagedUploadsCreate: {
            stagedTargets: [{ url: "https://staged.test/up", resourceUrl: "https://staged.test/res", parameters: [{ name: "acl", value: "private" }] }],
            userErrors: [],
          },
        });
      case "SyncPilotProductFields": {
        const product = products.get((variables.product as { id: string }).id)!;
        const [entry] = variables.media as { originalSource: string; alt: string }[];
        const image = { id: `gid://shopify/MediaImage/${++n}`, alt: entry.alt, url: `https://cdn.test/${n}.png`, status: "UPLOADED", polls: 0 };
        product.media.push(image);
        return answer({ productUpdate: { product: { media: { nodes: product.media.slice(-5).map(node) } }, userErrors: [] } });
      }
      case "SyncPilotMediaStatus":
        return answer({
          nodes: (variables.ids as string[]).map((id) => {
            const image = find(id);
            if (!image) return null;
            if (++image.polls > 1) image.status = "READY";
            return node(image);
          }),
        });
      case "SyncPilotFileReferences": {
        const [file] = variables.files as { id: string; alt?: string; originalSource?: string; referencesToRemove?: string[] }[];
        const image = find(file.id)!;
        if (image.status !== "READY")
          return answer({ fileUpdate: { files: null, userErrors: [{ code: "NON_READY_STATE", message: "Not ready" }] } });
        if (file.alt !== undefined) image.alt = file.alt;
        if (file.originalSource) {
          image.status = "PROCESSING";
          image.polls = 0;
        }
        if (file.referencesToRemove)
          for (const product of products.values()) product.media = product.media.filter((m) => m.id !== file.id);
        return answer({ fileUpdate: { files: [{ id: image.id, alt: image.alt, fileStatus: image.status }], userErrors: [] } });
      }
      case "SyncPilotProductMedia":
        return answer({ product: { media: { nodes: products.get(String(variables.id))!.media.map(node) } } });
      case "SyncPilotProductVariants":
        return answer({
          product: {
            variants: {
              nodes: products.get(String(variables.id))!.variants.map((v) => ({ id: v.id, media: { nodes: v.media ? [{ id: v.media }] : [] } })),
            },
          },
        });
      case "SyncPilotReorderMedia": {
        const product = products.get(String(variables.id))!;
        for (const move of variables.moves as { id: string; newPosition: string }[]) {
          const image = product.media.find((m) => m.id === move.id)!;
          product.media = product.media.filter((m) => m !== image);
          product.media.splice(Number(move.newPosition), 0, image);
        }
        jobs.set("gid://shopify/Job/1", 1);
        return answer({ productReorderMedia: { job: { id: "gid://shopify/Job/1", done: false }, mediaUserErrors: [] } });
      }
      case "SyncPilotJobStatus": {
        const left = jobs.get(String(variables.id)) ?? 0;
        jobs.set(String(variables.id), left - 1);
        return answer({ job: { id: variables.id, done: left <= 0 } });
      }
      case "SyncPilotVariantMediaAttach":
      case "SyncPilotVariantMediaDetach": {
        const product = products.get(String(variables.productId))!;
        const [entry] = variables.variantMedia as { variantId: string; mediaIds: string[] }[];
        const variant = product.variants.find((v) => v.id === entry.variantId)!;
        const key = name === "SyncPilotVariantMediaAttach" ? "productVariantAppendMedia" : "productVariantDetachMedia";
        if (key === "productVariantAppendMedia" && variant.media)
          return answer({ [key]: { userErrors: [{ code: "ALREADY_HAS_MEDIA", message: "Has media" }] } });
        variant.media = key === "productVariantAppendMedia" ? entry.mediaIds[0] : null;
        return answer({ [key]: { userErrors: [] } });
      }
    }
    throw new Error(`Not answered: ${name}`);
  };
  const createWithFiles = async (input: Record<string, unknown>) => {
    const id = "gid://shopify/Product/2";
    const [file] = input.files as { filename: string; alt: string }[];
    const image = { id: `gid://shopify/MediaImage/${++n}`, alt: file.alt, url: `https://cdn.test/${file.filename.replace(".png", "")}_x.png`, status: "READY", polls: 2 };
    products.set(id, { media: [image], variants: [{ id: "gid://shopify/ProductVariant/2", media: image.id }] });
    return { product: { id, variants: { nodes: [{ id: "gid://shopify/ProductVariant/2" }] } }, userErrors: [] };
  };
  return { request, calls, products, createWithFiles };
}

describe("contract case T9 (images, except its delete part)", () => {
  it("makes a valid PNG", () => {
    const png = solidPng(8);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.subarray(12, 16).toString("ascii")).toBe("IHDR");
  });

  it("records the staged upload, the copy with files, order, fileUpdate and variant images", async () => {
    const s = store();
    const uploads: { url: string; method?: string; headers?: unknown }[] = [];
    let clock = Date.parse("2026-11-26T10:00:00Z");
    const result = await caseT9(s.request, "gid://shopify/Product/1", ["gid://shopify/ProductVariant/1"], {
      fetch: async (url, init) => {
        uploads.push({ url, method: init?.method, headers: init?.headers });
        return new Response(null, { status: 200 });
      },
      wait: async (ms) => {
        clock += ms;
      },
      now: () => new Date(clock),
      deliveries: async () => 2,
      createWithFiles: s.createWithFiles,
      scopes: ["read_products", "write_products", "write_files"],
    });
    expect(result.status).toBe("RECORDED");
    expect(uploads).toEqual([
      { url: "https://staged.test/up", method: "PUT", headers: { "Content-Type": "image/png", acl: "private" } },
    ]);
    expect(result.report).toMatchObject({
      writeFilesScope: true,
      created: ["gid://shopify/Product/2"],
      staged: { putStatus: 200, parameters: ["acl"] },
      added: { earlyRefusal: ["NON_READY_STATE"], deliveriesWhileProcessing: 2, stamp: { width: 64, height: 64, fileSize: 300 } },
      productSetFiles: { mediaImages: 1, variantAttached: true, filenameToken: true, sameStamp: true },
      order: { jobReturned: true, doneAtOnce: false, done: true, zeroBased: true },
      fileUpdate: { altInResponse: "T9 alt", replaceKeptId: true },
      variantImage: { attached: true, secondAppendErrors: ["ALREADY_HAS_MEDIA"], detachErrors: [] },
      removal: { removedFromProduct: true },
    });
    // It only ever named its own products.
    for (const call of s.calls) {
      if (call.document.includes("SyncPilotJobStatus")) continue;
      const ids = [call.variables.id, call.variables.productId, (call.variables.product as { id?: string } | undefined)?.id].filter(Boolean);
      for (const id of ids) expect(["gid://shopify/Product/1", "gid://shopify/Product/2"]).toContain(id);
    }
  });
});
