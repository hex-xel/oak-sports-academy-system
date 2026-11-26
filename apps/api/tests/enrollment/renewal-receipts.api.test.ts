import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createRenewalCheckout, getRenewalEligibility } from "../../src/modules/enrollment/renewal.service.js";
import { createRenewalReceiptService } from "../../src/modules/enrollment/renewal-receipts.service.js";
import { createPaymentReceiptService } from "../../src/modules/enrollment/payment-receipts.service.js";
import { changeModuleProgress } from "../../src/modules/enrollment/module-progress.service.js";
import { verifyAuditChain } from "../../src/modules/audit/audit.service.js";
import { imageValidationFixtures } from "../../scripts/helpers/image-validation-fixtures.js";
import { validateRegistrationImage, type ImageInput, type ValidatedImage } from "../../src/modules/documents/image-validation.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";

const fixture = createSecurityDatabase({ concurrency: true }), helpers = renewalFoundationFixture(fixture);
let server: AppRuntime, png: ImageInput, jpeg: ImageInput;
const objects = new Map<string, { bytes: Buffer; mimeType: "image/png" | "image/jpeg" }>();
const storage = {
  upload: vi.fn(async (key: string, image: ValidatedImage) => { objects.set(key, { bytes: Buffer.from(image.bytes), mimeType: image.mimeType }); }),
  remove: vi.fn(async (key: string) => { objects.delete(key); }),
  download: vi.fn(async (key: string) => { const image = objects.get(key); if (!image) throw new Error("Synthetic missing object"); return image; }),
};
const service = createRenewalReceiptService({ storage, client: fixture.runtime });
const token = async (id: string) => (await createSession(id, {}, fixture.runtime)).sessionToken;
const path = (id: string) => `/api/v1/student/renewals/${id}/receipt`;
async function setup() {
  const source = await helpers.source(false, new Date(Date.now() - 60 * 86400000));
  for (const suffix of ["1", "2", "3"]) fixture.ownEnrollmentOffer(`00700000-0000-4000-8000-00000000000${suffix}`);
  const quote = await fixture.asUser(fixture.alice.id, async tx => {
    const state = await getRenewalEligibility(tx);
    return createRenewalCheckout(tx, { operationId: randomUUID(), offerId: state.offers[0]!.id, offerVersion: state.offers[0]!.version,
      expectedCurrentPackageVersion: state.currentPackageVersion!, expectedProgressVersion: state.progressVersion, frequency: 2, availability: "weekday" },
    { mode: "synthetic", gcash: { payeeName: "Synthetic Receipt Payee", assetVersion: "a".repeat(64) }, qrPh: { payeeName: "Synthetic Receipt Payee", assetVersion: "b".repeat(64) } });
  });
  fixture.ownRenewalRecord("enrollment_checkouts", quote.id); fixture.ownRenewalRecord("renewal_checkout_context", quote.id);
  return { source, quote, bearer: await token(fixture.alice.id), intent: { checkoutId: quote.id, operationId: randomUUID() } };
}
function upload(bearer: string, checkout: string, operation: string, image = png) {
  return request(server.app).post(path(checkout)).set("Authorization", `Bearer ${bearer}`).set("Content-Type", image.mimeType)
    .set("X-File-Extension", image.mimeType === "image/png" ? "png" : "jpg").set("X-Receipt-Operation-Id", operation).send(image.bytes);
}
async function completeModule() {
  const r = await fixture.asUser(fixture.actor.id, tx => changeModuleProgress(tx, fixture.alice.id, "1",
    { operationId: randomUUID(), expectedVersion: 1, confirmed: true, assessmentNote: "Synthetic assessed completion." }, "COMPLETE"));
  fixture.ownRenewalRecord("module_progress", r.progressId); fixture.ownRenewalRecord("module_progress_operations", r.operationId); fixture.ownRenewalRecord("module_progress_revisions", r.revisionId);
}

describe("own renewal receipt HTTP, compensation and private binary content", () => {
  beforeAll(async () => { await fixture.connect(); const images = await imageValidationFixtures(); png = images.find(r => r.accepted && r.input.mimeType === "image/png")!.input; jpeg = images.find(r => r.accepted && r.input.mimeType === "image/jpeg")!.input; });
  beforeEach(async () => { await fixture.reset(); objects.clear(); vi.clearAllMocks(); server = createApp({ paymentReceiptStorage: storage }); });
  afterEach(() => server.close()); afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("rejects foreign/first checkout, wrong role, client authority and spoofed data before private upload", async () => {
    const s = await setup(), bob = await token(fixture.bob.id), admin = await token(fixture.actor.id);
    expect((await upload(bob, s.quote.id, randomUUID())).status).toBe(403);
    expect((await upload(admin, s.quote.id, randomUUID())).status).toBe(403);
    expect((await upload(s.bearer, s.source.checkoutId, randomUUID())).status).toBe(403);
    expect((await request(server.app).post(`${path(s.quote.id)}?objectKey=untrusted`).set("Authorization", `Bearer ${s.bearer}`).send({})).status).toBe(400);
    const spoof = { ...png, bytes: Buffer.alloc(5120) }; expect((await upload(s.bearer, s.quote.id, randomUUID(), spoof)).status).toBe(400);
    await expect(createPaymentReceiptService({ storage, client: fixture.runtime }).authorize(s.bearer, s.intent)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(storage.upload).not.toHaveBeenCalled(); expect(await fixture.admin.paymentReceipt.count()).toBe(0);
  });

  it("accepts PNG/JPEG, replays exact original evidence and exposes only curated own status", async () => {
    const s = await setup(), saved = await upload(s.bearer, s.quote.id, s.intent.operationId); expect(saved.status).toBe(200);
    expect((await upload(s.bearer, s.quote.id, s.intent.operationId)).body).toEqual(saved.body); expect(storage.upload).toHaveBeenCalledTimes(1);
    expect((await upload(s.bearer, s.quote.id, s.intent.operationId, jpeg)).status).toBe(409);
    expect((await upload(s.bearer, s.quote.id, randomUUID(), jpeg)).status).toBe(200);
    const found = await request(server.app).get(`${path(s.quote.id)}/operations/${s.intent.operationId}`).set("Authorization", `Bearer ${s.bearer}`);
    expect(found.status).toBe(200); expect(found.headers["cache-control"]).toBe("no-store");
    expect(Object.keys(found.body).sort()).toEqual(["checkoutId", "createdAt", "id", "mimeType", "retryAfterSeconds", "state", "usable"]);
    expect(found.body).toMatchObject({ id: saved.body.receiptId, state: "Ready", usable: true, retryAfterSeconds: 0 });
    expect((await request(server.app).get(`${path(s.quote.id)}/operations/${s.intent.operationId}`).set("Authorization", `Bearer ${await token(fixture.bob.id)}`)).status).toBe(403);
    expect(await fixture.admin.enrollmentPayment.count({ where: { purpose: "RENEWAL" } })).toBe(0); expect(await fixture.admin.medicalCreditRedemption.count()).toBe(0);
    // The verifier requires hash-link order; an unordered SELECT can return any order.
    const rows = await fixture.admin.auditLog.findMany();
    const byPreviousHash = new Map(rows.map(row => [row.previousHash, row]));
    expect(byPreviousHash.size).toBe(rows.length);
    const chain: typeof rows = [];
    let previousHash = "0".repeat(64);
    for (const _ of rows) {
      const next = byPreviousHash.get(previousHash);
      if (!next) break;
      chain.push(next);
      byPreviousHash.delete(previousHash);
      previousHash = next.currentHash;
    }
    expect(chain).toHaveLength(rows.length);
    expect(verifyAuditChain(chain).valid).toBe(true);
  });

  it("streams verified own/Admin content without provider URLs and refuses foreign or corrupted objects", async () => {
    const s = await setup(), saved = await service.upload(s.bearer, s.intent, png), admin = await token(fixture.actor.id);
    for (const [audience, bearer] of [["student", s.bearer], ["admin", admin]]) {
      const view = await request(server.app).get(`/api/v1/${audience}/renewals/receipts/${saved.receiptId}/content`).set("Authorization", `Bearer ${bearer}`);
      expect(view.status).toBe(200); expect(view.headers["cache-control"]).toBe("no-store"); expect(view.headers["content-type"]).toContain("image/png");
      expect(view.body).toEqual((await validateRegistrationImage(png)).bytes);
    }
    await expect(service.content(await token(fixture.bob.id), saved.receiptId, "STUDENT")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(service.content(s.bearer, saved.receiptId, "ADMIN")).rejects.toMatchObject({ code: "FORBIDDEN" });
    storage.download.mockResolvedValueOnce({ bytes: Buffer.alloc(png.bytes.length), mimeType: "image/png" });
    await expect(service.content(s.bearer, saved.receiptId, "STUDENT")).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });

  it("retires own unattached Ready evidence, keeps a cleanup tombstone and never revives its operation", async () => {
    const s = await setup(), saved = await service.upload(s.bearer, s.intent, png);
    const removed = await request(server.app).post(`${path(s.quote.id)}/operations/${s.intent.operationId}/remove`).set("Authorization", `Bearer ${s.bearer}`).send({});
    expect(removed.status).toBe(200); expect(removed.body).toMatchObject({ state: "CleanupPending", usable: false }); expect(removed.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(objects.size).toBe(0); await expect(service.content(s.bearer, saved.receiptId, "STUDENT")).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await expect(service.upload(s.bearer, s.intent, png)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    expect((await service.remove(s.bearer, s.intent)).id).toBe(saved.receiptId);
    expect(await fixture.admin.paymentReceipt.findUnique({ where: { id: saved.receiptId } })).toMatchObject({ state: "FAILED", paymentId: null, cleanupPending: true });
  });

  it("cleans failed provider uploads and retains an exact retry target when deletion also fails", async () => {
    const s = await setup(); storage.upload.mockRejectedValueOnce(new Error("Synthetic private provider failure")); storage.remove.mockRejectedValueOnce(new Error("Synthetic delete failure"));
    await expect(service.upload(s.bearer, s.intent, png)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(await service.status(s.bearer, s.intent)).toMatchObject({ state: "CleanupPending", usable: false });
    expect((await service.remove(s.bearer, s.intent)).state).toBe("CleanupPending");
    expect(await fixture.admin.paymentReceipt.count({ where: { state: "READY" } })).toBe(0);
  });

  it("finishes exact cleanup only after its immutable deadline and retains the failed operation", async () => {
    const s = await setup(), id = randomUUID(), createdAt = new Date(Date.now() - 240000), deadline = new Date(Date.now() - 120000);
    // Explicit owned baseline models a previously failed upload without sleeping or rewriting its protected clock.
    await fixture.admin.paymentReceipt.create({ data: { id, operationId: s.intent.operationId, userId: fixture.alice.id, checkoutId: s.quote.id,
      amountDueCentavos: 399900, objectKey: `${fixture.alice.id}/${id}.png`, mimeType: "image/png", byteSize: 5120,
      checksum: "a".repeat(64), width: 400, height: 400, state: "FAILED", cleanupPending: true, createdAt, cleanupNotBefore: deadline } });
    expect(await service.remove(s.bearer, s.intent)).toMatchObject({ id, state: "Failed", usable: false, retryAfterSeconds: 0 });
    expect(await fixture.admin.paymentReceipt.findUnique({ where: { id } })).toMatchObject({ state: "FAILED", cleanupPending: false, cleanupNotBefore: deadline });
    await expect(service.upload(s.bearer, s.intent, png)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
  });

  it("rechecks progression after provider I/O and compensates only the original non-Ready upload", async () => {
    const s = await setup(); storage.upload.mockImplementationOnce(async (key, image) => { objects.set(key, { bytes: image.bytes, mimeType: image.mimeType }); await completeModule(); });
    await expect(service.upload(s.bearer, s.intent, png)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    expect(objects.size).toBe(0); expect(await service.status(s.bearer, s.intent)).toMatchObject({ state: "CleanupPending", usable: false });
    expect(await fixture.admin.renewalActivation.count()).toBe(0);
  });

  it("does not resurrect a removed in-flight upload or return bytes after concurrent removal", async () => {
    const s = await setup(); let release!: () => void, entered!: () => void;
    const waiting = new Promise<void>(r => { release = r; }), started = new Promise<void>(r => { entered = r; });
    storage.upload.mockImplementationOnce(async (key, image) => { entered(); await waiting; objects.set(key, { bytes: image.bytes, mimeType: image.mimeType }); });
    const pending = service.upload(s.bearer, s.intent, png); const rejected = expect(pending).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await started; try { await service.remove(s.bearer, s.intent); } finally { release(); } await rejected;
    expect(objects.size).toBe(0); expect((await service.status(s.bearer, s.intent)).state).toBe("CleanupPending");
    const second = { checkoutId: s.quote.id, operationId: randomUUID() }, saved = await service.upload(s.bearer, second, png);
    storage.download.mockImplementationOnce(async key => { const image = objects.get(key)!; await service.remove(s.bearer, second); return image; });
    await expect(service.content(s.bearer, saved.receiptId, "STUDENT")).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
  });

  it("preserves attached evidence and denies old first-receipt operation adoption", async () => {
    const s = await setup(), saved = await service.upload(s.bearer, s.intent, png);
    await fixture.admin.$transaction(async tx => {
      const paymentId = await helpers.claim(tx, { id: s.quote.id, userId: fixture.alice.id, offerId: s.quote.offer.id, amount: 399900 }, { evidence: false });
      await tx.paymentReceipt.update({ where: { id: saved.receiptId }, data: { paymentId } });
    });
    await expect(service.remove(s.bearer, s.intent)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" }); expect(objects.size).toBe(1);
    const oldOperation = randomUUID(), oldId = randomUUID(), now = new Date();
    await fixture.admin.paymentReceipt.create({ data: { id: oldId, operationId: oldOperation, userId: fixture.alice.id, checkoutId: s.source.checkoutId,
      amountDueCentavos: 649900, objectKey: `${fixture.alice.id}/${oldId}.png`, mimeType: "image/png", byteSize: 5120, checksum: "a".repeat(64), width: 400, height: 400, state: "READY", createdAt: now, readyAt: now } });
    await expect(service.status(s.bearer, { checkoutId: s.quote.id, operationId: oldOperation })).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await expect(fixture.admin.paymentReceipt.update({ where: { id: oldId }, data: { state: "FAILED", readyAt: null, cleanupPending: true, cleanupNotBefore: new Date(Date.now() + 120000) } })).rejects.toThrow();
  });
});
