import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { useStoreStructure } from "../../../app/services/variant-pass.server";
import { syncingPair } from "../two-way-fixtures";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-variants";
import {
  approve,
  conflicts,
  keysOf,
  level,
  owner,
  settle,
  switches,
  twins,
  variantPair,
  variantRows,
} from "./harness";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-variants");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
    budgetBelowHalf: () => false,
  };
});

const openHolds = async (linkId: string) =>
  (await conflicts(linkId, "STRUCTURE_HOLD")).filter((row) => row.status === "OPEN");

describe.skipIf(!process.env.TEST_DATABASE_URL)("the structure compare", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    expect(fake.crossed()).toEqual([]);
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("a renamed value holds; while held, adds wait and other fields sync; fixed by hand, the hold closes and the add runs", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
    await fake.renameValue(f.a, a.id, "L", "Large");
    await settle(clock, f);
    expect(await openHolds(saved.id)).toHaveLength(1);
    expect(fake.mutations()).toEqual([]);
    expect(fake.variantOf(f.b, b.id, "L")).toBeDefined();
    await fake.addVariant(f.a, a.id, { size: "XL" }, false);
    await fake.edit(f.a, a.id, { vendor: "Held but syncing" });
    await settle(clock, f);
    expect(fake.get(f.b, b.id)!.vendor).toBe("Held but syncing");
    expect(fake.mutations("SyncPilotVariantsCreate")).toEqual([]);
    // A person makes the options match by hand in B.
    await fake.renameValue(f.b, b.id, "L", "Large");
    await settle(clock, f);
    expect(await openHolds(saved.id)).toHaveLength(0);
    expect((await conflicts(saved.id, "STRUCTURE_HOLD"))[0]).toMatchObject({
      status: "RESOLVED",
      resolution: "AUTO",
    });
    expect(fake.variantOf(f.b, b.id, "XL")).toBeDefined();
  });

  it("a new option on an existing product holds, and so does a value reorder", async () => {
    const f = await variantPair();
    const first = await twins(clock, f, ["M", "L"]);
    await fake.addOption(f.a, first.a.id, "Color", "Grey");
    const second = await twins(clock, f, ["M", "L"]);
    await fake.reorderValues(f.b, second.b.id, ["L", "M"]);
    await settle(clock, f);
    expect((await openHolds(first.link.id))[0].details).toMatchObject({
      reasons: expect.arrayContaining(["OPTION_NAMES"]),
    });
    expect((await openHolds(second.link.id))[0].details).toMatchObject({
      reasons: ["VALUES:Size"],
    });
    expect(fake.mutations()).toEqual([]);
  });

  it("a held removal of a value's last variant raises no hold", async () => {
    const f = await variantPair();
    const { a, link: saved } = await twins(clock, f, ["M", "L"]);
    await fake.deleteVariant(f.a, a.id, "L");
    await settle(clock, f);
    expect(await conflicts(saved.id, "STRUCTURE_HOLD")).toEqual([]);
  });

  it("\"Use store A's\" is refused at the button while deletes are off or the direction is unapproved, and the hold stays", async () => {
    const f = await variantPair();
    const { a, link: saved } = await twins(clock, f, ["M", "L"]);
    await fake.renameValue(f.a, a.id, "L", "Large");
    await settle(clock, f);
    await expect(
      useStoreStructure(owner(f), { linkId: saved.id, use: "A" }),
    ).rejects.toMatchObject({ code: "DELETES_DISABLED", status: 409 });
    switches({ DELETE: true });
    await expect(
      useStoreStructure(owner(f), { linkId: saved.id, use: "A" }),
    ).rejects.toMatchObject({ code: "DELETE_DIRECTION_UNAPPROVED" });
    // Approving the other direction does not do: B loses variants under A's structure.
    await approve(f, "B");
    await expect(
      useStoreStructure(owner(f), { linkId: saved.id, use: "A" }),
    ).rejects.toMatchObject({ code: "DELETE_DIRECTION_UNAPPROVED" });
    expect(await openHolds(saved.id)).toHaveLength(1);
    expect(fake.mutations("SyncPilotStructureRewrite")).toEqual([]);
    // An owner of another workspace is told the link does not exist.
    const stranger = await syncingPair("ON");
    await expect(
      useStoreStructure(
        { shop: stranger.a, userId: "101", role: "OWNER" },
        { linkId: saved.id, use: "A" },
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("\"Use store A's\", with AUTOMATIC off: matched variants keep their ids, items and stock, only what A lacks is removed from B, images are untouched, and the hold closes", async () => {
    const f = await variantPair();
    await approve(f, "A");
    const { a, b, link: saved } = await twins(clock, f, ["M", "L"], { stock: 6 });
    await fake.renameValue(f.a, a.id, "L", "Large");
    await settle(clock, f);
    const extra = await fake.addVariant(f.b, b.id, { size: "S" });
    await settle(clock, f);
    expect(fake.mutations("SyncPilotVariantsCreate")).toEqual([]);
    const before = fake.get(f.b, b.id)!.variants.map((v) => ({ id: v.id, item: v.item }));
    const media = [...fake.get(f.b, b.id)!.media];
    switches({ DELETE: true, AUTOMATIC: false });
    await useStoreStructure(owner(f), { linkId: saved.id, use: "A" });
    await settle(clock, f);
    const [call] = fake.mutations("SyncPilotStructureRewrite");
    expect(call.shop).toBe(f.b);
    expect(call.variables.identifier).toEqual({ id: b.id });
    expect(call.variables.input).not.toHaveProperty("files");
    const after = fake.get(f.b, b.id)!;
    expect(after.variants.map((v) => v.options[0].value).sort()).toEqual(["Large", "M"]);
    expect(after.variants.map((v) => v.id).sort()).toEqual(
      before.filter((v) => v.id !== extra.id).map((v) => v.id).sort(),
    );
    expect(after.media).toEqual(media);
    expect(after.options[0].values).toEqual(["M", "Large"]);
    for (const variant of after.variants)
      expect(level(f.b, variant.item, f.location.B)).toBe(6);
    expect((await conflicts(saved.id, "STRUCTURE_HOLD"))[0]).toMatchObject({
      status: "RESOLVED",
      resolution: "USE_A",
    });
    for (const row of (await variantRows(saved.id)).filter((r) => r.state === "ACTIVE"))
      expect((await keysOf(row.id)).filter((k) => k.state !== "RETIRED")).toHaveLength(1);
    expect(fake.get(f.a, a.id)!.variants).toHaveLength(2);
  });

  it("a delete gate closed after the click: the pass ends with the hold open, sends nothing and does not reschedule", async () => {
    switches({ DELETE: true });
    const f = await variantPair();
    await approve(f, "A");
    const { a, link: saved } = await twins(clock, f, ["M", "L"]);
    await fake.renameValue(f.a, a.id, "L", "Large");
    await settle(clock, f);
    const { jobId } = await useStoreStructure(owner(f), { linkId: saved.id, use: "A" });
    switches({ DELETE: false });
    await settle(clock, f);
    expect(fake.mutations("SyncPilotStructureRewrite")).toEqual([]);
    expect(await openHolds(saved.id)).toHaveLength(1);
    const job = await prisma.syncJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe("SUCCEEDED");
    expect(
      await prisma.syncAttempt.findFirst({ where: { jobId, errorCode: "STRUCTURE_REWRITE_REFUSED" } }),
    ).not.toBeNull();
  });

  it("\"Use store B's\" rewrites store A the same way, removing the variant only A has", async () => {
    const f = await variantPair();
    switches({ DELETE: true });
    await approve(f, "B");
    const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
    await fake.reorderValues(f.b, b.id, ["L", "M"]);
    await settle(clock, f);
    await fake.addVariant(f.a, a.id, { size: "S" });
    await settle(clock, f);
    await useStoreStructure(owner(f), { linkId: saved.id, use: "B" });
    await settle(clock, f);
    const [call] = fake.mutations("SyncPilotStructureRewrite");
    expect(call.shop).toBe(f.a);
    expect(fake.get(f.a, a.id)!.options[0].values).toEqual(["L", "M"]);
    expect(fake.get(f.a, a.id)!.variants.map((v) => v.options[0].value).sort()).toEqual(["L", "M"]);
    expect(await openHolds(saved.id)).toHaveLength(0);
  });
});
