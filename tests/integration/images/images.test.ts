import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import {
  confirmPairing,
  disconnectStore,
} from "../../../app/services/control-plane.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { imageHooks } from "../../../app/services/image-pass.server";
import { resumePair } from "../../../app/services/pair-controls.server";
import { rearmNow } from "../../../app/services/product-scheduler.server";
import {
  letGuardThrough,
  undoGuardHold,
} from "../../../app/services/product-actions.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "../products/fake-products";
import { link, owner, productPair, settle, switches } from "../products/harness";
import {
  crossedMedia,
  image,
  installMedia,
  media,
  twinOf,
  video,
  withImages,
} from "./fake-media";
import {
  adds,
  editMedia,
  imageWrites,
  linkedImages,
  mediaRows,
  named,
  runFor,
} from "./harness";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("../products/fake-products");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
  };
});

const stampOf = (item: { width: number; height: number; fileSize: number }) => [
  item.width,
  item.height,
  item.fileSize,
];

describe.skipIf(!process.env.TEST_DATABASE_URL)("images (package 6)", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    media.reset();
    installMedia();
    switches();
  });
  afterEach(async () => {
    // Each read and write used its own store's token and GIDs.
    expect(fake.crossed()).toEqual([]);
    expect(crossedMedia()).toEqual([]);
    imageHooks.effect = undefined;
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("the manual link pairs images by content stamp, and nothing is written when they match", async () => {
    const { link: row } = await linkedImages(clock, 3);
    const rows = await mediaRows(row.id);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.state === "ACTIVE" && r.gidA && r.gidB && r.stampA && r.stampB)).toBe(true);
    expect(imageWrites()).toEqual([]);
  });

  it("the manual link makes the winner's alt and image order cross, logged as OWNER_LINK", async () => {
    const f = await productPair();
    const one = image({ alt: "Front" }),
      two = image({ alt: "Back" });
    const a = withImages(f.a, [one, two]);
    const b = withImages(f.b, [twinOf(two, { alt: "Back B" }), twinOf(one)], { handle: a.handle });
    await link(f, a, b);
    await settle(clock);
    expect(fake.get(f.b, b.id)!.media!.map(stampOf)).toEqual([one, two].map(stampOf));
    expect(fake.get(f.b, b.id)!.media!.map((m) => m.alt)).toEqual(["Front", "Back"]);
    expect(named("SyncPilotReorderMedia", f.b)).toHaveLength(1);
    expect(imageWrites(f.a)).toEqual([]);
    const logged = await prisma.syncConflict.findMany({
      where: { workspaceId: f.workspaceId, resolution: "OWNER_LINK" },
    });
    expect(logged.map((r) => r.field).sort()).toEqual(["imageAlt", "mediaOrder"]);
  });

  it("a new image in A is added to B once, one call, ADDING until READY, and never copied back", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    const added = image({ alt: "New" });
    await editMedia(f.a, a, (list) => [...list, added]);
    await settle(clock);
    expect(adds(f.b)).toHaveLength(1);
    expect(adds(f.a)).toEqual([]);
    const target = fake.get(f.b, b.id)!.media!;
    expect(target.map(stampOf)).toEqual(fake.get(f.a, a.id)!.media!.map(stampOf));
    expect(target[1].alt).toBe("New");
    const rows = await mediaRows(row.id);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.state === "ACTIVE" && r.stampA && r.stampB)).toBe(true);
    expect(
      await prisma.syncJob.count({ where: { linkId: row.id, operation: "MEDIA_FOLLOWUP" } }),
    ).toBeGreaterThan(0);
    // The add read the source URL just before use, in store A, with A's token.
    expect(named("SyncPilotMediaStatus", f.a).length).toBeGreaterThan(0);
    // Its echo and the follow-up's pass wrote nothing more.
    await settle(clock);
    expect(imageWrites()).toHaveLength(1);
  });

  it("the same new picture added in both stores pairs by stamp, with no write", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    const added = image({ alt: "Both" });
    await editMedia(f.a, a, (list) => [...list, added]);
    const twin = twinOf(added);
    fake.owner.set(twin.id, f.b);
    await editMedia(f.b, b, (list) => [...list, twin]);
    await settle(clock);
    expect(imageWrites()).toEqual([]);
    const rows = await mediaRows(row.id);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.gidA === added.id)).toMatchObject({ gidB: twin.id, state: "ACTIVE" });
  });

  it("a replaced file (a new stamp at READY) is replaced in B with fileUpdate originalSource", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    const source = fake.get(f.a, a.id)!.media![0];
    Object.assign(source, { width: 1200, height: 900, fileSize: 777, url: "https://cdn.test/files/1200x900-777-1.jpg" });
    await fake.edit(f.a, a.id, {});
    await settle(clock);
    const [replace] = named("SyncPilotFileReferences", f.b);
    expect(replace.variables.files).toEqual([{ id: b.media![0].id, originalSource: source.url }]);
    expect(fake.get(f.b, b.id)!.media!.map(stampOf)).toEqual([[1200, 900, 777]]);
    const [only] = await mediaRows(row.id);
    expect(only).toMatchObject({ state: "ACTIVE", stampB: { width: 1200, height: 900, fileSize: 777 } });
    expect(imageWrites(f.a)).toEqual([]);
  });

  it("an add whose response was lost, beside a person's image in B: both listed SKIPPED and flagged, nothing doubled", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    media.fault("addImage", "lostResponse");
    fake.before = (call) => {
      if (call.operation !== "SyncPilotProductFields" || call.shop !== f.b || !call.variables.media) return;
      fake.before = undefined;
      const person = image({ alt: "Person in B", createdAt: fake.time });
      fake.owner.set(person.id, f.b);
      fake.get(f.b, b.id)!.media!.push(person);
    };
    await editMedia(f.a, a, (list) => [...list, image({ alt: "From A" })]);
    await settle(clock);
    expect(adds(f.b)).toHaveLength(1);
    expect(adds(f.a)).toEqual([]);
    expect(fake.get(f.a, a.id)!.media).toHaveLength(2);
    expect(fake.get(f.b, b.id)!.media).toHaveLength(3);
    const skipped = (await mediaRows(row.id)).filter((r) => r.state === "SKIPPED");
    expect(skipped).toHaveLength(3);
    expect(
      await prisma.syncConflict.count({ where: { resourceId: row.id, code: "MEDIA_PAIRING", status: "OPEN" } }),
    ).toBe(1);
    expect(
      await prisma.writeIntent.count({ where: { productMappingId: row.id, kind: "MEDIA", status: "PENDING" } }),
    ).toBe(0);
  });

  it("an alt edit crosses with fileUpdate; both edited: newest wins and one overwrite is logged", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    fake.get(f.b, b.id)!.media![0].alt = "Edited in B";
    await fake.edit(f.b, b.id, {});
    await settle(clock);
    expect(fake.get(f.a, a.id)!.media![0].alt).toBe("Edited in B");
    expect(named("SyncPilotFileReferences", f.a)).toHaveLength(1);
    fake.get(f.a, a.id)!.media![0].alt = "A again";
    await fake.edit(f.a, a.id, {}, false);
    fake.get(f.b, b.id)!.media![0].alt = "B again";
    await fake.edit(f.b, b.id, {});
    await settle(clock);
    expect(fake.get(f.a, a.id)!.media![0].alt).toBe("B again");
    const logged = await prisma.syncConflict.findMany({
      where: { resourceId: row.id, code: "AUTO_OVERWRITE", field: "imageAlt", resolution: "AUTO_NEWEST" },
    });
    expect(logged).toHaveLength(1);
    expect(logged[0].details).toMatchObject({ winner: "B", landed: true, clock: "APPROXIMATE" });
  });

  it("an image removed in A is removed from B with referencesToRemove; an alt edit there is logged", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 2);
    const second = b.media![1].id;
    fake.get(f.b, b.id)!.media![1].alt = "Edited in B";
    await fake.edit(f.b, b.id, {}, false);
    await editMedia(f.a, a, (list) => list.slice(0, 1));
    await settle(clock);
    expect(fake.get(f.b, b.id)!.media).toHaveLength(1);
    const [removal] = named("SyncPilotFileReferences", f.b);
    expect(removal.variables.files).toEqual([
      { id: second, referencesToRemove: [b.id] },
    ]);
    const rows = await mediaRows(row.id);
    expect(rows.map((r) => r.state).sort()).toEqual(["ACTIVE", "REMOVED"]);
    const [logged] = await prisma.syncConflict.findMany({
      where: { resourceId: row.id, code: "AUTO_OVERWRITE", field: "imageRemoved" },
    });
    expect(logged.targetValue).toMatchObject({ alt: "Edited in B" });
    expect(adds()).toEqual([]);
  });

  it("an image order changed in A is sent to B, zero-based, and B's base is the order sent", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 3);
    const third = b.media![2].id;
    await editMedia(f.a, a, (list) => [list[2], list[0], list[1]]);
    await settle(clock);
    expect(fake.get(f.b, b.id)!.media!.map(stampOf)).toEqual(fake.get(f.a, a.id)!.media!.map(stampOf));
    const [reorder] = named("SyncPilotReorderMedia", f.b);
    expect(reorder.variables.moves).toEqual([{ id: third, newPosition: "0" }]);
    expect(named("SyncPilotReorderMedia", f.a)).toEqual([]);
    const sides = await prisma.linkSide.findMany({ where: { productMappingId: row.id } });
    expect(sides.every((side) => side.mediaJobId === null)).toBe(true);
  });

  it("a read during a reorder job writes nothing to the other store", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 3);
    media.reorderMs = 60_000;
    await editMedia(f.a, a, (list) => [list[2], list[0], list[1]]);
    await runFor(clock, 12_000, 6_000);
    const during = await prisma.linkSide.findFirstOrThrow({ where: { productMappingId: row.id, side: "B" } });
    expect(during.mediaJobId).not.toBeNull();
    // While the job runs, B still shows its old order; a pass reading it compares nothing there.
    await fake.edit(f.b, b.id, {});
    await runFor(clock, 12_000, 6_000);
    expect(named("SyncPilotReorderMedia", f.a)).toEqual([]);
    await settle(clock);
    expect(named("SyncPilotReorderMedia", f.a)).toEqual([]);
    expect(named("SyncPilotReorderMedia", f.b)).toHaveLength(1);
    expect(fake.get(f.b, b.id)!.media!.map(stampOf)).toEqual(fake.get(f.a, a.id)!.media!.map(stampOf));
    expect(named("SyncPilotJobStatus", f.b).length).toBeGreaterThan(0);
    const after = await prisma.linkSide.findFirstOrThrow({ where: { productMappingId: row.id, side: "B" } });
    expect(after.mediaJobId).toBeNull();
  });

  it("a variant's image crosses: append, then detach and append when it changes", async () => {
    const { f, a, b } = await linkedImages(clock, 2);
    fake.get(f.a, a.id)!.variants[0].media = a.media![0].id;
    await fake.edit(f.a, a.id, {});
    await settle(clock);
    expect(fake.get(f.b, b.id)!.variants[0].media).toBe(b.media![0].id);
    fake.get(f.a, a.id)!.variants[0].media = a.media![1].id;
    await fake.edit(f.a, a.id, {});
    await settle(clock);
    expect(fake.get(f.b, b.id)!.variants[0].media).toBe(b.media![1].id);
    expect(named("SyncPilotVariantMediaDetach", f.b)).toHaveLength(1);
    expect(named("SyncPilotVariantMediaAttach", f.b)).toHaveLength(2);
    expect(imageWrites(f.a)).toEqual([]);
  });

  it("video and 3D are SKIPPED: listed, never added or removed", async () => {
    const { f, a, link: row } = await linkedImages(clock, 1);
    const clip = video();
    fake.owner.set(clip.id, f.a);
    await editMedia(f.a, a, (list) => [...list, clip]);
    await settle(clock);
    expect(imageWrites()).toEqual([]);
    const skipped = (await mediaRows(row.id)).filter((r) => r.state === "SKIPPED");
    expect(skipped).toMatchObject([{ gidA: clip.id, mediaType: "VIDEO" }]);
    await editMedia(f.a, a, (list) => list.filter((m) => m.id !== clip.id));
    await settle(clock);
    expect(imageWrites()).toEqual([]);
  });

  it("an image that stays in ADDING for 30 minutes becomes FAILED with TIMEOUT and MEDIA_FAILED", async () => {
    const { f, a, link: row } = await linkedImages(clock, 1);
    media.stuckNext = 1;
    await editMedia(f.a, a, (list) => [...list, image()]);
    await runFor(clock, 30_000, 6_000);
    expect((await mediaRows(row.id)).filter((r) => r.state === "ADDING")).toHaveLength(1);
    await runFor(clock, 32 * 60_000);
    const rows = await mediaRows(row.id);
    expect(rows.filter((r) => r.state === "ADDING")).toEqual([]);
    expect(rows.find((r) => r.state === "FAILED")).toMatchObject({ lastErrorCode: "TIMEOUT" });
    expect(
      await prisma.syncConflict.count({ where: { resourceId: row.id, code: "MEDIA_FAILED", status: "OPEN" } }),
    ).toBe(1);
    // The product stays ACTIVE, and its fields still sync.
    expect((await prisma.productMapping.findUniqueOrThrow({ where: { id: row.id } })).state).toBe("ACTIVE");
    expect(f).toBeTruthy();
  });

  it("fileUpdate's temporary refusals retry with backoff and never become FIELD_REJECTED", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    for (const code of ["NON_READY_STATE", "FILE_LOCKED", "MEDIA_CANNOT_BE_MODIFIED"])
      media.error("SyncPilotFileReferences", code);
    fake.get(f.b, b.id)!.media![0].alt = "Edited in B";
    await fake.edit(f.b, b.id, {});
    // Backoff 10, 20 and 40 s: longer than a settle's quiet rounds.
    await runFor(clock, 3 * 60_000, 6_000);
    await settle(clock);
    expect(fake.get(f.a, a.id)!.media![0].alt).toBe("Edited in B");
    expect(named("SyncPilotFileReferences", f.a)).toHaveLength(4);
    expect(
      await prisma.syncConflict.count({ where: { resourceId: row.id, code: "FIELD_REJECTED" } }),
    ).toBe(0);
    expect(
      await prisma.syncAttempt.count({ where: { errorCode: "MEDIA_BUSY", job: { linkId: row.id } } }),
    ).toBe(3);
  });

  it("any other refusal is a rejected value: FIELD_REJECTED, and not sent again while both values stand", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    media.error("SyncPilotFileReferences", "ALT_VALUE_LIMIT_EXCEEDED");
    fake.get(f.b, b.id)!.media![0].alt = "x".repeat(600);
    await fake.edit(f.b, b.id, {});
    await settle(clock);
    expect(
      await prisma.syncConflict.findMany({ where: { resourceId: row.id, code: "FIELD_REJECTED", status: "OPEN" } }),
    ).toMatchObject([{ field: expect.stringMatching(/^alt:/) }]);
    await fake.edit(f.a, a.id, { title: "Another edit" });
    await settle(clock);
    expect(named("SyncPilotFileReferences")).toHaveLength(1);
    expect(fake.get(f.b, b.id)!.title).toBe("Another edit");
  });

  it("image writes count toward the loop stop: over 30 rounds in 10 minutes holds the link", async () => {
    const { f, b, link: row } = await linkedImages(clock, 1);
    await prisma.writeIntent.createMany({
      data: Array.from({ length: 30 }, (_, n) => ({
        productMappingId: row.id,
        side: "A",
        shopDomain: f.a,
        kind: "MEDIA",
        sent: { op: "alt" },
        status: "APPLIED",
        jobId: `round-${n}`,
      })),
    });
    fake.get(f.b, b.id)!.media![0].alt = "Loop";
    await fake.edit(f.b, b.id, {});
    await settle(clock);
    expect(imageWrites()).toEqual([]);
    expect(await prisma.productMapping.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      state: "HELD",
      holdReason: "LOOP_SUSPECTED",
    });
  });

  it("INVALID_FAILED_MEDIA_STATE on an image the app added: removed with fileDelete", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    await editMedia(f.a, a, (list) => [...list, image()]);
    await settle(clock);
    const added = fake.get(f.b, b.id)!.media![1];
    added.status = "FAILED";
    added.error = "IMAGE_PROCESSING_FAILURE";
    await editMedia(f.a, a, (list) => list.slice(0, 1));
    await settle(clock);
    expect(named("SyncPilotFileDelete", f.b).map((c) => c.variables.fileIds)).toEqual([[added.id]]);
    expect(fake.get(f.b, b.id)!.media).toHaveLength(1);
    expect((await mediaRows(row.id)).map((r) => r.state).sort()).toEqual(["ACTIVE", "REMOVED"]);
    expect(
      await prisma.syncConflict.count({ where: { resourceId: row.id, code: "FIELD_REJECTED" } }),
    ).toBe(0);
  });

  it("IMAGE_DOWNLOAD_FAILURE falls back to a staged upload of bytes from Shopify's CDN", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    media.failDownloadNext = 1;
    const added = image({ alt: "Fallback" });
    await editMedia(f.a, a, (list) => [...list, added]);
    await settle(clock);
    expect(named("SyncPilotStagedUpload", f.b)).toHaveLength(1);
    expect(media.uploads.map((u) => u.method)).toEqual(["GET", "PUT"]);
    expect(named("SyncPilotFileDelete", f.b)).toHaveLength(1);
    const target = fake.get(f.b, b.id)!.media!;
    expect(target.map(stampOf)).toEqual(fake.get(f.a, a.id)!.media!.map(stampOf));
    expect(target.every((m) => m.status === "READY")).toBe(true);
    const rows = await mediaRows(row.id);
    expect(rows.every((r) => r.state === "ACTIVE")).toBe(true);
    expect(await prisma.syncConflict.count({ where: { resourceId: row.id, code: "MEDIA_FAILED" } })).toBe(0);
  });

  it("the image-removal guard holds removals over its limit; Let these through sends them", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 3);
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: { limits: { guard: { IMAGE_REMOVALS: 1 } } },
    });
    await editMedia(f.a, a, (list) => list.slice(0, 1));
    await settle(clock);
    expect(fake.get(f.b, b.id)!.media).toHaveLength(2);
    const automation = await prisma.pairAutomation.findUniqueOrThrow({ where: { id: f.automation!.id } });
    expect((automation.holds as Record<string, { held: boolean; links: string[] }>)["IMAGE_REMOVALS:A"]).toMatchObject({
      held: true,
      links: [row.id],
    });
    await letGuardThrough(owner(f), { kind: "IMAGE_REMOVALS", side: "A" });
    await settle(clock);
    expect(fake.get(f.b, b.id)!.media).toHaveLength(1);
    expect(adds()).toEqual([]);
  });

  it("Undo of a held image removal adds the image back where it was removed", async () => {
    const { f, a, b } = await linkedImages(clock, 2);
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: { limits: { guard: { IMAGE_REMOVALS: 0 } } },
    });
    await editMedia(f.a, a, (list) => list.slice(0, 1));
    await settle(clock);
    expect(fake.get(f.b, b.id)!.media).toHaveLength(2);
    await undoGuardHold(owner(f), { kind: "IMAGE_REMOVALS", side: "A" });
    await settle(clock);
    expect(fake.get(f.a, a.id)!.media!.map(stampOf)).toEqual(fake.get(f.b, b.id)!.media!.map(stampOf));
    expect(adds(f.a)).toHaveLength(1);
    expect(named("SyncPilotFileReferences", f.b)).toEqual([]);
  });

  it("a disconnect during a media poll leaves no row in ADDING after pairing again and Resume", async () => {
    const { f, a, b, link: row } = await linkedImages(clock, 1);
    media.processMs = 10 * 60_000;
    await editMedia(f.a, a, (list) => [...list, image()]);
    await runFor(clock, 30_000, 6_000);
    expect((await mediaRows(row.id)).filter((r) => r.state === "ADDING")).toHaveLength(1);
    await disconnectStore(owner(f), f.b);
    const cancelled = await prisma.syncJob.findMany({
      where: { linkId: row.id, operation: "MEDIA_FOLLOWUP" },
    });
    expect(cancelled.every((job) => job.status === "CANCELLED")).toBe(true);
    // The two owners pair the stores again, from B, and B's owner resumes.
    const now = await databaseNow();
    const request = await prisma.storePairingRequest.create({
      data: {
        initiatingShop: f.b,
        destinationShop: f.a,
        state: "ACCEPTED",
        expiresAt: new Date(now.getTime() + 3_600_000),
        initiatingActor: "202",
        destinationActor: "101",
        destinationApprovedAt: now,
        organizationConfirmed: true,
      },
    });
    const ownerB = { shop: f.b, userId: "202", role: "OWNER" as const };
    await confirmPairing(ownerB, { requestId: request.id });
    await resumePair(ownerB);
    rearmNow();
    await runFor(clock, 12 * 60_000);
    const rows = await mediaRows(row.id);
    expect(rows.filter((r) => r.state === "ADDING")).toEqual([]);
    expect(rows.every((r) => r.state === "ACTIVE" && r.stampB)).toBe(true);
    expect(fake.get(f.b, b.id)!.media).toHaveLength(2);
  });

  it("Watch only: a new image logs WOULD_WRITE and sends nothing", async () => {
    const { f, a } = await linkedImages(clock, 1);
    await prisma.pairAutomation.update({ where: { id: f.automation!.id }, data: { status: "OBSERVING" } });
    await editMedia(f.a, a, (list) => [...list, image()]);
    await settle(clock);
    expect(imageWrites()).toEqual([]);
    const [attempt] = await prisma.syncAttempt.findMany({ where: { errorCode: "WOULD_WRITE" } , orderBy: { startedAt: "desc" }, take: 1 });
    expect(JSON.stringify(attempt.details)).toContain('"op":"add"');
  });
});
