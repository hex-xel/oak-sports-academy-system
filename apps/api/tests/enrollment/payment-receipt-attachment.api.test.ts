import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { enrollmentFixture, readyReceiptFixture } from "./helpers.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { prisma } from "../../src/lib/prisma.js";
import { submitPayment } from "../../src/modules/enrollment/enrollment.service.js";
import { imageValidationFixtures } from "../../scripts/helpers/image-validation-fixtures.js";
import { verifyAuditChain } from "../../src/modules/audit/audit.service.js";
import type { PaymentDestinationSnapshot } from "@oak/shared";

const fixture = createSecurityDatabase({ concurrency: true }); let server: AppRuntime;
const signed = "https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/sign/registration-documents/receipt.png?token=synthetic";
const storage = { upload: vi.fn<(...args: unknown[]) => Promise<void>>(), remove: vi.fn<(...args: unknown[]) => Promise<void>>(),
  createSignedUrl: vi.fn<(...args: unknown[]) => Promise<string>>(),
  download: vi.fn<(key:string)=>Promise<{bytes:Buffer;mimeType:"image/png"|"image/jpeg"}>>() };
const token = async (id: string) => (await createSession(id, {}, fixture.runtime)).sessionToken;
async function setup() {
  const seed = await enrollmentFixture(fixture, fixture.alice.id);
  const claim = { operationId: randomUUID(), checkoutId: seed.checkout.id, method: "qr_ph" as const, amountSentCentavos: 649900, reference: `SYNTHETIC-${randomUUID()}` };
  return { ...seed, claim, destination: seed.checkout.destinationSnapshot as unknown as PaymentDestinationSnapshot, bearer: await token(fixture.alice.id) };
}
const submit = (input: Parameters<typeof submitPayment>[1], destination: Parameters<typeof submitPayment>[2]) => fixture.asUser(fixture.alice.id, tx => submitPayment(tx, input, destination));

describe("required new payment image attachment and own/Admin private viewing", () => {
  beforeAll(() => fixture.connect()); beforeEach(async () => {
    await fixture.reset(); storage.download.mockReset(); storage.upload.mockReset().mockResolvedValue(); storage.remove.mockReset().mockResolvedValue(); storage.createSignedUrl.mockReset().mockResolvedValue(signed);
    server = createApp({ paymentReceiptStorage: storage });
  });
  afterEach(() => server.close()); afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("requires Ready own evidence and revokes the old no-image runtime entry point", async () => {
    const seed = await setup();
    await expect(submit(seed.claim, seed.destination)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(submit({ ...seed.claim, receiptId: randomUUID() }, seed.destination)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw`SELECT * FROM public.oak_enrollment_submit(${seed.claim.operationId}::uuid,${seed.checkout.id}::uuid,'gcash',649900,'NO-IMAGE')`)).rejects.toThrow();
    const bob = await enrollmentFixture(fixture, fixture.bob.id, true); const foreign = await readyReceiptFixture(fixture, bob.checkout.id);
    await expect(submit({ ...seed.claim, receiptId: foreign }, seed.destination)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    expect(await fixture.admin.enrollmentPayment.count()).toBe(0);
  });

  it("uploads then atomically attaches, replays only the same image, and signs only for own Student/Admin", async () => {
    const seed = await setup(); const image = (await imageValidationFixtures()).find(row => row.accepted && row.input.mimeType === "image/png")!.input;
    const uploaded = await request(server.app).put("/api/v1/student/payment-receipts").set("Authorization", `Bearer ${seed.bearer}`)
      .set("Content-Type", "image/png").set("X-File-Extension", "png").set("X-Checkout-Id", seed.checkout.id).set("X-Receipt-Operation-Id", randomUUID()).send(image.bytes);
    expect(uploaded.status).toBe(200); const receiptId = uploaded.body.receiptId as string;
    const input = { ...seed.claim, receiptId }; const payment = await submit(input, seed.destination);
    expect(payment.receiptId).toBe(receiptId); expect(await submit(input, seed.destination)).toEqual(payment);
    await expect(submit({ ...input, receiptId: randomUUID() }, seed.destination)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    expect(await fixture.admin.paymentReceipt.findUnique({ where: { id: receiptId } })).toMatchObject({ paymentId: payment.id, state: "READY" });
    for (const [audience, bearer] of [["student", seed.bearer], ["admin", await token(fixture.actor.id)]]) {
      const view = await request(server.app).get(`/api/v1/${audience}/payments/${payment.id}/receipt`).set("Authorization", `Bearer ${bearer}`);
      expect(view.status).toBe(200); expect(view.headers["cache-control"]).toBe("no-store");
      expect(Object.keys(view.body).sort()).toEqual(["available", "expiresAt", "url"]); expect(view.body.available).toBe(true);
    }
    const validated=storage.upload.mock.calls[0]?.[1] as {bytes:Buffer;mimeType:"image/png"};
    storage.download.mockResolvedValue({bytes:validated.bytes,mimeType:validated.mimeType});
    for(const [audience,bearer] of [["student",seed.bearer],["admin",await token(fixture.actor.id)]]){
      const view=await request(server.app).get(`/api/v1/${audience}/payments/${payment.id}/receipt/content`).set("Authorization",`Bearer ${bearer}`);
      expect(view.status).toBe(200);expect(view.headers["content-type"]).toContain("image/png");expect(view.body).toEqual(validated.bytes);
    }
    const downloads=storage.download.mock.calls.length;
    expect((await request(server.app).get(`/api/v1/student/payments/${payment.id}/receipt/content`).set("Authorization",`Bearer ${await token(fixture.bob.id)}`)).status).toBe(403);
    expect(storage.download).toHaveBeenCalledTimes(downloads);
    storage.download.mockResolvedValue({bytes:Buffer.alloc(validated.bytes.length,0),mimeType:"image/png"});
    expect((await request(server.app).get(`/api/v1/student/payments/${payment.id}/receipt/content`).set("Authorization",`Bearer ${seed.bearer}`)).status).toBe(500);
    const bob = await token(fixture.bob.id);
    expect((await request(server.app).get(`/api/v1/student/payments/${payment.id}/receipt`).set("Authorization", `Bearer ${bob}`)).status).toBe(403);
    expect((await request(server.app).get(`/api/v1/admin/payments/${payment.id}/receipt`).set("Authorization", `Bearer ${seed.bearer}`)).status).toBe(403);
    expect(storage.createSignedUrl).toHaveBeenCalledTimes(2); expect(storage.createSignedUrl.mock.calls.every(call => call[1] === 60)).toBe(true);
    expect(verifyAuditChain(await fixture.admin.auditLog.findMany()).valid).toBe(true); expect(await fixture.admin.packageEntitlement.count()).toBe(0);
  });

  it("rolls attachment and claim back together and permits a later identical retry", async () => {
    const seed = await setup(); const receiptId = await readyReceiptFixture(fixture, seed.checkout.id);
    const input = { ...seed.claim, receiptId };
    await expect(fixture.asUser(fixture.alice.id, async tx => { await submitPayment(tx, input, seed.destination); throw new Error("Synthetic rollback"); })).rejects.toThrow("Synthetic rollback");
    expect(await fixture.admin.enrollmentPayment.count()).toBe(0); expect(await fixture.admin.paymentReceipt.findUnique({ where: { id: receiptId } })).toMatchObject({ paymentId: null });
    await submit(input, seed.destination); await expect(submit({ ...input, operationId: randomUUID(), reference: "OTHER" }, seed.destination)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
  });

  it("recovers historical no-image operations without fabricating evidence", async () => {
    const seed = await setup(); const rows = await fixture.admin.$queryRaw<Array<{ hash: string }>>`SELECT encode(sha256(convert_to(jsonb_build_object(
      'checkout',${seed.checkout.id}::uuid,'method','gcash'::text,'amount',649900,'reference',upper(${seed.claim.reference}))::text,'UTF8')),'hex') AS hash`;
    const old = await fixture.admin.enrollmentPayment.create({ data: { userId: fixture.alice.id, checkoutId: seed.checkout.id,
      method: "GCASH", amountSentCentavos: 649900, reference: seed.claim.reference, canonicalReference: seed.claim.reference.toUpperCase(), operationId: seed.claim.operationId, payloadHash: rows[0]!.hash } });
    expect(await submit({ ...seed.claim, method: "gcash" }, seed.destination)).toMatchObject({ id: old.id, status: "Pending" });
    const view = await request(server.app).get(`/api/v1/student/payments/${old.id}/receipt`).set("Authorization", `Bearer ${seed.bearer}`);
    expect(view.status).toBe(200); expect(view.body).toEqual({ available: false }); expect(storage.createSignedUrl).not.toHaveBeenCalled();
  });
});
