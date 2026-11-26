import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { useStoreStructure } from "../../../app/services/variant-pass.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-variants";
import {
  approve,
  conflicts,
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

const holds = async (linkId: string) =>
  (await conflicts(linkId, "STRUCTURE_HOLD")).map((c) => [c.status, c.resolution]);

/** STRUCTURE_HOLD raised by the variant step itself, and the owner's rewrite (5.4 Structure). */
describe.skipIf(!process.env.TEST_DATABASE_URL)("structure holds", () => {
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

  it("a hold raised only by a create the other store's values block stays open at each later pass, and sends nothing", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
    await fake.deleteVariant(f.a, a.id, "L");
    await settle(clock, f);
    // Re-created with another SKU: no rebind, and B's held L takes the value.
    await fake.addVariant(f.a, a.id, { size: "L", sku: "OTHER-SKU" });
    await settle(clock, f);
    expect(await holds(saved.id)).toEqual([["OPEN", null]]);
    for (const title of ["Poke 1", "Poke 2"]) {
      await fake.edit(f.a, a.id, { title });
      await settle(clock, f);
      expect(fake.get(f.b, b.id)!.title).toBe(title);
    }
    expect(await holds(saved.id)).toEqual([["OPEN", null]]);
    expect(fake.mutations("SyncPilotVariantsCreate")).toEqual([]);
    expect(fake.get(f.b, b.id)!.variants).toHaveLength(2);
  });

  it("a create Shopify refused is not sent again while neither store's structure changes; a change there lets it try once more", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M"]);
    for (let i = 0; i < 3; i++)
      fake.fault("SyncPilotVariantsCreate", { kind: "refuse", code: "OPTION_VALUE_DOES_NOT_EXIST" });
    await fake.addVariant(f.a, a.id, { size: "XL" });
    await settle(clock, f);
    expect(await holds(saved.id)).toEqual([["OPEN", null]]);
    for (const title of ["Poke 1", "Poke 2"]) {
      await fake.edit(f.a, a.id, { title });
      await settle(clock, f);
    }
    expect(fake.mutations("SyncPilotVariantsCreate")).toHaveLength(1);
    expect(await holds(saved.id)).toEqual([["OPEN", null]]);
    // A person changes B's structure: the hold closes, and the create is sent again.
    fake.faults.clear();
    await fake.addVariant(f.b, b.id, { size: "S" });
    await settle(clock, f);
    expect(fake.mutations("SyncPilotVariantsCreate").filter((m) => m.shop === f.b)).toHaveLength(2);
    expect(fake.variantOf(f.b, b.id, "XL")).toBeDefined();
    expect((await holds(saved.id))[0]).toEqual(["RESOLVED", "AUTO"]);
  });

  it("each store removed the variant the other kept: the hold stays open at each later pass, and nothing is deleted", async () => {
    switches({ DELETE: true });
    const f = await variantPair();
    await approve(f, "A");
    await approve(f, "B");
    const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
    await fake.deleteVariant(f.a, a.id, "L", false);
    await fake.deleteVariant(f.b, b.id, "M");
    await settle(clock, f);
    expect(await holds(saved.id)).toEqual([["OPEN", null]]);
    for (const title of ["Poke 1", "Poke 2"]) {
      await fake.edit(f.a, a.id, { title });
      await settle(clock, f);
      expect(fake.get(f.b, b.id)!.title).toBe(title);
    }
    expect(await holds(saved.id)).toEqual([["OPEN", null]]);
    expect(fake.mutations("SyncPilotVariantsDelete")).toEqual([]);
  });

  it("\"Use store A's\" keeps a variant both stores have that no row paired yet: B's keeps its id and stock, and only what A lacks is removed", async () => {
    const f = await variantPair();
    await approve(f, "A");
    const { a, b, link: saved } = await twins(clock, f, ["M", "L"], { stock: 6 });
    await fake.renameValue(f.a, a.id, "L", "Large");
    await settle(clock, f);
    const sA = await fake.addVariant(f.a, a.id, { size: "S", sku: "S-1" }, false);
    const sB = await fake.addVariant(f.b, b.id, { size: "S", sku: "S-1" }, false);
    fake.stock.stock(f.a, sA.item, f.location.A, 5, { product: a.id });
    fake.stock.stock(f.b, sB.item, f.location.B, 9, { product: b.id });
    switches({ DELETE: true });
    await useStoreStructure(owner(f), { linkId: saved.id, use: "A" });
    await settle(clock, f);
    const [call] = fake.mutations("SyncPilotStructureRewrite");
    const sent = (call.variables.input as { variants: { id?: string }[] }).variants;
    expect(sent.map((v) => v.id)).toContain(sB.id);
    expect(sent.filter((v) => !v.id)).toEqual([]);
    expect(fake.variantOf(f.b, b.id, "S")!.id).toBe(sB.id);
    expect(level(f.b, sB.item, f.location.B)).toBe(9);
    expect(level(f.a, sA.item, f.location.A)).toBe(5);
    const row = (await variantRows(saved.id)).find((r) => r.sourceVariantGid === sA.id)!;
    expect(row).toMatchObject({ state: "ACTIVE", targetVariantGid: sB.id });
    expect(await holds(saved.id)).toEqual([["RESOLVED", "USE_A"]]);
  });

  it("a structure choice whose pass runs after the pair turned OBSERVING pairs nothing and sends nothing", async () => {
    const f = await variantPair();
    await approve(f, "A");
    const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
    await fake.renameValue(f.a, a.id, "L", "Large");
    await settle(clock, f);
    await fake.addVariant(f.a, a.id, { size: "S", sku: "S-1" }, false);
    await fake.addVariant(f.b, b.id, { size: "S", sku: "S-1" }, false);
    switches({ DELETE: true });
    await useStoreStructure(owner(f), { linkId: saved.id, use: "A" });
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: { status: "OBSERVING" },
    });
    await settle(clock, f);
    expect(fake.mutations()).toEqual([]);
    expect(await variantRows(saved.id)).toHaveLength(2);
    expect(await holds(saved.id)).toEqual([["OPEN", null]]);
  });

  it("\"Use store B's\" is refused at the button while INVENTORY is off and the rewrite would add a variant to A; the hold stays", async () => {
    const f = await variantPair();
    await approve(f, "B");
    const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
    // A's L is removed while deletes are off: held, so B's L has no live pair.
    await fake.deleteVariant(f.a, a.id, "L");
    await settle(clock, f);
    await fake.renameValue(f.b, b.id, "M", "Medium");
    await settle(clock, f);
    expect(await holds(saved.id)).toEqual([["OPEN", null]]);
    switches({ DELETE: true, INVENTORY: false });
    await expect(
      useStoreStructure(owner(f), { linkId: saved.id, use: "B" }),
    ).rejects.toMatchObject({ code: "INVENTORY_WRITES_DISABLED", status: 409 });
    expect(await holds(saved.id)).toEqual([["OPEN", null]]);
    expect(fake.mutations("SyncPilotStructureRewrite")).toEqual([]);
  });

  it("INVENTORY turned off after the click: a rewrite that adds a variant ends the pass with the hold open, sends nothing and leaves no intent", async () => {
    const f = await variantPair();
    await approve(f, "A");
    const { a, link: saved } = await twins(clock, f, ["M", "L"]);
    await fake.renameValue(f.a, a.id, "L", "Large");
    await settle(clock, f);
    await fake.addVariant(f.a, a.id, { size: "XL" });
    await settle(clock, f);
    switches({ DELETE: true });
    const { jobId } = await useStoreStructure(owner(f), { linkId: saved.id, use: "A" });
    switches({ DELETE: true, INVENTORY: false });
    await settle(clock, f);
    expect(fake.mutations("SyncPilotStructureRewrite")).toEqual([]);
    expect(await holds(saved.id)).toEqual([["OPEN", null]]);
    const job = await prisma.syncJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.status).toBe("SUCCEEDED");
    expect(
      await prisma.syncAttempt.findFirst({ where: { jobId, errorCode: "STRUCTURE_REWRITE_REFUSED" } }),
    ).not.toBeNull();
    expect(
      await prisma.writeIntent.count({ where: { productMappingId: saved.id, kind: "STRUCTURE" } }),
    ).toBe(0);
  });

  it("a pair blocked by a variant another link holds raises the hold once, and the pass ends instead of rescheduling for ever", async () => {
    const f = await variantPair();
    const other = await twins(clock, f, ["M"]);
    const { a, b, link: saved } = await twins(clock, f, ["M"]);
    await fake.addVariant(f.a, a.id, { size: "S", sku: "S-1" }, false);
    const sB = await fake.addVariant(f.b, b.id, { size: "S", sku: "S-1" }, false);
    // A stray row of the other link already holds B's S.
    await prisma.variantMapping.create({
      data: {
        workspaceId: f.workspaceId,
        sourceShopDomain: f.a,
        sourceVariantGid: "gid://shopify/ProductVariant/1",
        targetShopDomain: f.b,
        targetVariantGid: sB.id,
        productMappingId: other.link.id,
        state: "ACTIVE",
      },
    });
    await fake.edit(f.a, a.id, { title: "Pair me" });
    await settle(clock, f);
    expect(fake.get(f.b, b.id)!.title).toBe("Pair me");
    const [hold] = await conflicts(saved.id, "STRUCTURE_HOLD");
    expect(hold).toMatchObject({ status: "OPEN" });
    expect(hold.details).toMatchObject({ reasons: ["VARIANT_LINKED_ELSEWHERE"] });
    const attempts = await prisma.syncAttempt.count({
      where: { errorCode: "FENCED", job: { linkId: saved.id } },
    });
    expect(attempts).toBe(0);
    expect(fake.mutations()).toEqual([]);
  });
});
