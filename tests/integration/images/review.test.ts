import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { imageHooks, imageTransport } from "../../../app/services/image-pass.server";
import { undoGuardHold } from "../../../app/services/product-actions.server";
import { rearmNow } from "../../../app/services/product-scheduler.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake, type FakeProduct } from "../products/fake-products";
import { link, owner, productPair, settle, switches } from "../products/harness";
import { crossedMedia, image, installMedia, media, twinOf, withImages } from "./fake-media";
import { adds, editMedia, imageWrites, linkedImages, mediaRows, named, runFor } from "./harness";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("../products/fake-products");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
  };
});

const stamps = (product: FakeProduct | undefined) =>
  (product?.media ?? []).map((m) => `${m.width}x${m.height}-${m.fileSize}`);
const open = (linkId: string, code?: string) =>
  prisma.syncConflict.findMany({
    where: { resourceId: linkId, status: "OPEN", ...(code ? { code } : {}) },
  });

/** The review of package 6: each finding's scenario, as the reviewer's probes found it. */
describe.skipIf(!process.env.TEST_DATABASE_URL)("images, the package 6 review", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    media.reset();
    installMedia();
    switches();
  });
  afterEach(async () => {
    expect(fake.crossed()).toEqual([]);
    expect(crossedMedia()).toEqual([]);
    fake.before = undefined;
    imageHooks.effect = undefined;
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("1: the same picture added in both stores while B's is still processing is paired, never added", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    const x = image({ alt: "Both" });
    fake.owner.set(x.id, f.a);
    const twin = twinOf(x, { status: "PROCESSING", createdAt: fake.time, readyAt: fake.time + 40_000 });
    fake.owner.set(twin.id, f.b);
    fake.get(f.b, b.id)!.media!.push(twin);
    await editMedia(f.a, a, (list) => [...list, x]);
    await settle(clock);
    await runFor(clock, 2 * 60_000, 15_000);
    await settle(clock);
    expect(adds()).toEqual([]);
    expect(fake.get(f.b, b.id)!.media).toHaveLength(2);
    expect((await mediaRows(row.id)).find((r) => r.gidA === x.id)).toMatchObject({ gidB: twin.id, state: "ACTIVE" });
  });

  it("2: a picture held twice in A and once in B pairs one, and adds the surplus once", async () => {
    const f = await productPair();
    const one = image({ alt: "X" });
    const a = withImages(f.a, [one, twinOf(one)]);
    const b = withImages(f.b, [twinOf(one)], { handle: a.handle });
    await link(f, a, b);
    await settle(clock);
    await runFor(clock, 60_000, 15_000);
    await settle(clock);
    expect(fake.get(f.a, a.id)!.media).toHaveLength(2);
    expect(fake.get(f.b, b.id)!.media).toHaveLength(2);
    expect(adds(f.a)).toEqual([]);
    expect(adds(f.b)).toHaveLength(1);
  });

  it("3: the copy's own image left unpaired: the origin's image is not copied again", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    // What a copy leaves when its image did not pair: the origin's image and the copy's, no row.
    const origin = image({ alt: "O", width: 640, height: 480 });
    const copy = image({ alt: "O", width: 640, height: 480, fileSize: 1 }); // re-encoded: another size
    fake.owner.set(origin.id, f.a);
    fake.owner.set(copy.id, f.b);
    fake.get(f.b, b.id)!.media!.push(copy);
    const now = await databaseNow();
    await prisma.writeIntent.create({
      data: { productMappingId: row.id, side: "B", shopDomain: f.b, kind: "COPY", sent: {}, status: "APPLIED", resolvedAt: now },
    });
    await editMedia(f.a, a, (list) => [...list, origin]);
    await settle(clock);
    expect(adds()).toEqual([]);
    expect(fake.get(f.b, b.id)!.media).toHaveLength(2);
    expect(await open(row.id, "MEDIA_PAIRING")).toHaveLength(1);
  });

  it("4a: a variant image unpaired at link time, B newer: A's variant keeps its image and B's gets the copy", async () => {
    const f = await productPair();
    const one = image({ alt: "Front" });
    const a = withImages(f.a, [one]);
    a.variants[0].media = one.id;
    const b = fake.product(f.b, { handle: a.handle });
    await link(f, a, b);
    await settle(clock);
    await runFor(clock, 2 * 60_000, 15_000);
    await settle(clock);
    const A = fake.get(f.a, a.id)!,
      B = fake.get(f.b, b.id)!;
    expect(A.variants[0].media).toBe(one.id);
    expect(B.media).toHaveLength(1);
    expect(B.variants[0].media).toBe(B.media![0].id);
    expect(named("SyncPilotVariantMediaDetach", f.a)).toEqual([]);
  });

  it("4b: a variant image unpaired at link time, A's variant newer: B's variant gets it", async () => {
    const f = await productPair();
    const one = image({ alt: "Front" });
    const a = withImages(f.a, [one]);
    const b = fake.product(f.b, { handle: a.handle });
    a.variants[0].media = one.id;
    a.variants[0].updatedAt = fake.tick() + 50_000;
    await link(f, a, b);
    await settle(clock);
    await runFor(clock, 5 * 60_000, 15_000);
    await settle(clock);
    const B = fake.get(f.b, b.id)!;
    expect(B.media).toHaveLength(1);
    expect(B.variants[0].media).toBe(B.media![0].id);
  });

  it("4c: a variant image unpaired at link time, B holding another image: A's variant keeps its image", async () => {
    const f = await productPair();
    const one = image({ alt: "Front" });
    const other = image({ alt: "Other", width: 500, height: 500 });
    const a = withImages(f.a, [one]);
    a.variants[0].media = one.id;
    const b = withImages(f.b, [other], { handle: a.handle });
    await link(f, a, b);
    await settle(clock);
    await runFor(clock, 3 * 60_000, 15_000);
    await settle(clock);
    const A = fake.get(f.a, a.id)!,
      B = fake.get(f.b, b.id)!;
    expect(A.variants[0].media).toBe(one.id);
    const copy = B.media!.find((m) => m.width === one.width && m.fileSize === one.fileSize)!;
    expect(B.variants[0].media).toBe(copy.id);
    expect(named("SyncPilotVariantMediaDetach", f.a)).toEqual([]);
  });

  it("5: a held image removal leaves B's variant image alone, and Undo restores the image and its variant link", async () => {
    const { f, a, b } = await linkedImages(clock, 2);
    fake.get(f.a, a.id)!.variants[0].media = a.media![0].id;
    await fake.edit(f.a, a.id, {});
    await settle(clock);
    expect(fake.get(f.b, b.id)!.variants[0].media).toBe(b.media![0].id);
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: { limits: { guard: { IMAGE_REMOVALS: 0 } } },
    });
    const A = fake.get(f.a, a.id)!;
    A.variants[0].media = null; // Shopify detaches a removed image from its variant
    await editMedia(f.a, A, (list) => list.slice(1));
    await settle(clock);
    const B = fake.get(f.b, b.id)!;
    expect(B.media).toHaveLength(2);
    expect(B.variants[0].media).toBe(b.media![0].id);
    expect(named("SyncPilotVariantMediaDetach", f.b)).toEqual([]);
    await undoGuardHold(owner(f), { kind: "IMAGE_REMOVALS", side: "A" });
    await settle(clock);
    await runFor(clock, 60_000, 15_000);
    await settle(clock);
    const A2 = fake.get(f.a, a.id)!,
      B2 = fake.get(f.b, b.id)!;
    expect(stamps(A2)).toEqual(stamps(B2));
    expect(B2.variants[0].media).toBe(b.media![0].id);
    expect(A2.variants[0].media).toBe(A2.media!.find((m) => m.fileSize === b.media![0].fileSize)!.id);
  });

  it("6a: a new image put first in A takes the first place in B too", async () => {
    const { f, a, b } = await linkedImages(clock, 2);
    await editMedia(f.a, a, (list) => [image({ alt: "X" }), ...list]);
    await settle(clock);
    await runFor(clock, 2 * 60_000, 15_000);
    await settle(clock);
    expect(stamps(fake.get(f.b, b.id))).toEqual(stamps(fake.get(f.a, a.id)));
    expect(named("SyncPilotReorderMedia", f.a)).toEqual([]);
  });

  it("6b: a new image dragged to the front while B's copy processes takes the first place in B too", async () => {
    const { f, a, b } = await linkedImages(clock, 2);
    media.processMs = 90_000;
    await editMedia(f.a, a, (list) => [...list, image({ alt: "X" })]);
    await runFor(clock, 30_000, 6_000);
    expect(fake.get(f.b, b.id)!.media).toHaveLength(3);
    await editMedia(f.a, fake.get(f.a, a.id)!, (list) => [list[2], list[0], list[1]]);
    await runFor(clock, 4 * 60_000, 15_000);
    await settle(clock);
    expect(stamps(fake.get(f.b, b.id))).toEqual(stamps(fake.get(f.a, a.id)));
    expect(named("SyncPilotReorderMedia", f.a)).toEqual([]);
  });

  it("8: an image that takes 12 minutes still gets its variant image in B", async () => {
    const { f, a, b } = await linkedImages(clock, 1);
    media.processMs = 12 * 60_000;
    const x = image({ alt: "X" });
    fake.owner.set(x.id, f.a);
    const A = fake.get(f.a, a.id)!;
    A.variants[0].media = x.id;
    await editMedia(f.a, A, (list) => [...list, x]);
    await runFor(clock, 25 * 60_000, 15_000);
    await settle(clock);
    const B = fake.get(f.b, b.id)!;
    expect(B.media).toHaveLength(2);
    expect(B.variants[0].media).toBe(B.media![1].id);
  });

  it("9a: a staged upload whose PUT fails opens MEDIA_FAILED", async () => {
    const { f, a, link: row } = await linkedImages(clock, 1);
    const real = imageTransport.fetch;
    imageTransport.fetch = async (url, init) => {
      if ((init?.method ?? "GET") === "PUT") return new Response(null, { status: 500 });
      return real(url, init);
    };
    media.failDownloadNext = 1;
    await editMedia(f.a, a, (list) => [...list, image({ alt: "Fallback" })]);
    await settle(clock);
    await runFor(clock, 5 * 60_000, 30_000);
    await settle(clock);
    expect(await open(row.id, "MEDIA_FAILED")).toHaveLength(1);
    expect(named("SyncPilotStagedUpload")).toHaveLength(1);
  });

  it("9b: a crash after the failed image's fileDelete and before the staged add still adds the image", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    media.failDownloadNext = 1;
    let crashed = false;
    imageHooks.effect = (point, op) => {
      if (point === "bases-committed" && op === "delete" && !crashed) {
        crashed = true;
        throw new Error("crash");
      }
    };
    await editMedia(f.a, a, (list) => [...list, image({ alt: "Fallback" })]);
    await settle(clock);
    await runFor(clock, 5 * 60_000, 30_000);
    await settle(clock);
    expect(crashed).toBe(true);
    expect(stamps(fake.get(f.b, b.id))).toEqual(stamps(fake.get(f.a, a.id)));
    expect((await mediaRows(row.id)).every((r) => r.state === "ACTIVE")).toBe(true);
  });

  it("9c: a replaced file whose download fails in B falls back to a staged upload, or opens MEDIA_FAILED", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    const source = fake.get(f.a, a.id)!.media![0];
    Object.assign(source, { width: 1200, height: 900, fileSize: 777, url: "https://cdn.test/files/1200x900-777-1.jpg" });
    fake.before = (call) => {
      if (call.operation !== "SyncPilotMediaStatus" || call.shop !== f.b) return;
      const item = fake.get(f.b, b.id)!.media![0];
      if (item.status === "PROCESSING") {
        item.status = "FAILED";
        item.error = "IMAGE_DOWNLOAD_FAILURE";
      }
    };
    await fake.edit(f.a, a.id, {});
    await settle(clock);
    await runFor(clock, 3 * 60_000, 15_000);
    await settle(clock);
    // The staged copy fails too (every processing image in B fails here): Needs a look.
    expect(await open(row.id, "MEDIA_FAILED")).toHaveLength(1);
    expect(named("SyncPilotStagedUpload", f.b)).toHaveLength(1);
    expect(named("SyncPilotFileDelete", f.b)).toHaveLength(1);
  });

  it("9d: a replaced file whose download fails once falls back to a staged upload, like an add", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    const source = fake.get(f.a, a.id)!.media![0];
    Object.assign(source, { width: 1200, height: 900, fileSize: 777, url: "https://cdn.test/files/1200x900-777-1.jpg" });
    let failures = 1;
    fake.before = (call) => {
      if (call.operation !== "SyncPilotMediaStatus" || call.shop !== f.b || !failures) return;
      const item = fake.get(f.b, b.id)!.media![0];
      if (item.status === "PROCESSING") {
        failures--;
        item.status = "FAILED";
        item.error = "IMAGE_DOWNLOAD_FAILURE";
      }
    };
    await fake.edit(f.a, a.id, {});
    await settle(clock);
    await runFor(clock, 2 * 60_000, 15_000);
    await settle(clock);
    const B = fake.get(f.b, b.id)!;
    expect(stamps(B)).toEqual(stamps(fake.get(f.a, a.id)));
    expect(B.media!.every((m) => m.status === "READY")).toBe(true);
    expect(named("SyncPilotStagedUpload", f.b)).toHaveLength(1);
    expect((await mediaRows(row.id)).map((r) => r.state)).toEqual(["ACTIVE"]);
    expect(await open(row.id, "MEDIA_FAILED")).toEqual([]);
  });

  it("7: one image value flipping 3 times holds the link as LOOP_SUSPECTED", async () => {
    const { f, b, link: row } = await linkedImages(clock, 1);
    const [only] = await mediaRows(row.id);
    const now = await databaseNow();
    await prisma.writeIntent.createMany({
      data: ["First", "Second", "First", "Second"].map((value, n) => ({
        productMappingId: row.id,
        side: n % 2 ? "B" : "A",
        shopDomain: n % 2 ? f.b : f.a,
        kind: "MEDIA",
        sent: { op: "alt", rowId: only.id, value },
        status: "APPLIED",
        jobId: `flip-${n}`,
        startedAt: new Date(now.getTime() - (5 - n) * 60_000),
        resolvedAt: new Date(now.getTime() - (5 - n) * 60_000),
      })),
    });
    fake.get(f.b, b.id)!.media![0].alt = "First";
    await fake.edit(f.b, b.id, {});
    await settle(clock);
    expect(named("SyncPilotFileReferences")).toEqual([]);
    expect(await prisma.productMapping.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      state: "HELD",
      holdReason: "LOOP_SUSPECTED",
    });
  });

  it("10: a refused add is FIELD_REJECTED, and not sent again while the source image stands", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    media.error("addImage", "INVALID", "Image URL is invalid");
    const added = image({ alt: "Refused" });
    await editMedia(f.a, a, (list) => [...list, added]);
    await settle(clock);
    expect(adds(f.b)).toHaveLength(1);
    expect(await open(row.id, "FIELD_REJECTED")).toMatchObject([{ field: `add:${added.id}` }]);
    await fake.edit(f.a, a.id, { title: "Another edit" });
    await settle(clock);
    expect(fake.get(f.b, b.id)!.title).toBe("Another edit");
    expect(adds(f.b)).toHaveLength(1);
  });

  it("11: a replaced file that still reads as the old one, READY, is not taken as the new file", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    const item = fake.get(f.b, b.id)!.media![0];
    const old = { width: item.width, height: item.height, fileSize: item.fileSize };
    const next = { width: 1200, height: 900, fileSize: 777 };
    Object.assign(fake.get(f.a, a.id)!.media![0], next, { url: "https://cdn.test/files/1200x900-777-1.jpg" });
    // After the replace, B shows its old file, READY, for 20 seconds; then the new one.
    let until = 0;
    fake.before = (call) => {
      if (call.shop !== f.b) return;
      if (!until && item.status === "PROCESSING" && item.width === next.width) until = fake.time + 20_000;
      if (until) Object.assign(item, fake.time < until ? old : next, { status: "READY" });
    };
    await fake.edit(f.a, a.id, {});
    await settle(clock);
    await runFor(clock, 2 * 60_000, 15_000);
    await fake.edit(f.a, a.id, { title: "Later" });
    await settle(clock);
    expect(named("SyncPilotFileReferences", f.b)).toHaveLength(1);
    expect(named("SyncPilotFileReferences", f.a)).toEqual([]);
    const [only] = await mediaRows(row.id);
    expect(only).toMatchObject({ state: "ACTIVE", stampA: next, stampB: next });
  });

  it("12: an image the app was adding, gone while its removal is held, is not polled again every minute", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: { limits: { guard: { IMAGE_REMOVALS: 0 } } },
    });
    media.processMs = 10 * 60_000;
    await editMedia(f.a, a, (list) => [...list, image()]);
    await runFor(clock, 30_000, 6_000);
    // A person deletes the copy in B while it processes.
    const B = fake.get(f.b, b.id)!;
    B.media = B.media!.slice(0, 1);
    await runFor(clock, 60_000, 15_000);
    const polls = () => prisma.syncJob.count({ where: { linkId: row.id, operation: "MEDIA_FOLLOWUP" } });
    const first = await polls();
    for (let round = 0; round < 3; round++) {
      rearmNow();
      await runFor(clock, 60_000, 15_000);
    }
    expect(await polls()).toBe(first);
    expect((await mediaRows(row.id)).filter((r) => r.state === "ADDING")).toEqual([]);
    // The removal stays held: A keeps the image.
    expect(fake.get(f.a, a.id)!.media).toHaveLength(2);
  });

  it("13: an overwrite whose intent a later pass closes learns that it landed", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    media.fault("SyncPilotFileReferences", "lostResponse");
    fake.get(f.a, a.id)!.media![0].alt = "A again";
    await fake.edit(f.a, a.id, {}, false);
    fake.get(f.b, b.id)!.media![0].alt = "B again";
    await fake.edit(f.b, b.id, {});
    await settle(clock);
    await runFor(clock, 2 * 60_000, 15_000);
    expect(fake.get(f.a, a.id)!.media![0].alt).toBe("B again");
    const logged = await prisma.syncConflict.findMany({
      where: { resourceId: row.id, code: "AUTO_OVERWRITE", field: "imageAlt" },
    });
    expect(logged).toHaveLength(1);
    expect(logged[0].details).toMatchObject({ winner: "B", landed: true });
  });

  it("with SYNC_WRITE_ENABLED off no image write leaves; switched back on, the image crosses once", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    // The switch closes after the pass has started, as a deploy flips it mid-pass.
    fake.before = (call) => {
      if (call.operation === "SyncPilotProductMedia") vi.stubEnv("SYNC_WRITE_ENABLED", "false");
    };
    await editMedia(f.a, a, (list) => [...list, image({ alt: "Waits" })]);
    await settle(clock);
    expect(imageWrites()).toEqual([]);
    expect(await prisma.writeIntent.count({ where: { productMappingId: row.id, kind: "MEDIA" } })).toBe(0);
    const stopped = await prisma.syncAttempt.findMany({
      where: { errorCode: "WOULD_WRITE", job: { linkId: row.id } },
    });
    expect(stopped.length).toBeGreaterThan(0);
    expect(JSON.stringify(stopped[0].details)).toContain('"op":"add"');
    fake.before = undefined;
    vi.stubEnv("SYNC_WRITE_ENABLED", "true");
    await runFor(clock, 5 * 60_000, 30_000);
    await settle(clock);
    expect(adds(f.b)).toHaveLength(1);
    expect(stamps(fake.get(f.b, b.id))).toEqual(stamps(fake.get(f.a, a.id)));
    expect(imageWrites(f.a)).toEqual([]);
  });
});
