import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { enrollmentFixture } from "./helpers.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createPaymentReceiptService } from "../../src/modules/enrollment/payment-receipts.service.js";
import { imageValidationFixtures } from "../../scripts/helpers/image-validation-fixtures.js";
import { verifyAuditChain } from "../../src/modules/audit/audit.service.js";

const fixture = createSecurityDatabase();
type Image = Awaited<ReturnType<typeof imageValidationFixtures>>[number]["input"];
let image: Image;
const storage = { upload: vi.fn<(...args: unknown[]) => Promise<void>>(), remove: vi.fn<(...args: unknown[]) => Promise<void>>() };
const service = createPaymentReceiptService({ client: fixture.runtime, storage });
async function setup() {
  const seed = await enrollmentFixture(fixture, fixture.alice.id);
  const token = (await createSession(fixture.alice.id, {}, fixture.runtime)).sessionToken;
  return { ...seed, token, input: { checkoutId: seed.checkout.id, operationId: randomUUID() } };
}

describe("private receipt validated upload staging and owned compensation", () => {
  beforeAll(async () => {
    await fixture.connect(); const images = await imageValidationFixtures(); image = images.find(row => row.accepted)!.input;
  });
  beforeEach(async () => { await fixture.reset(); storage.upload.mockReset().mockResolvedValue(); storage.remove.mockReset().mockResolvedValue(); });
  afterAll(() => fixture.close());

  it("uploads once, returns only Ready identity and replays without duplicate provider/audit writes", async () => {
    const seed = await setup(); const receipt = await service.upload(seed.token, seed.input, image);
    expect(receipt).toEqual({ receiptId: expect.any(String), state: "Ready" });
    expect(await service.upload(seed.token, seed.input, image)).toEqual(receipt);
    expect(storage.upload).toHaveBeenCalledTimes(1); expect(storage.remove).not.toHaveBeenCalled();
    const metadata = await fixture.admin.paymentReceipt.findUniqueOrThrow({ where: { id: receipt.receiptId } });
    expect(metadata).toMatchObject({ state: "READY", userId: fixture.alice.id, checkoutId: seed.checkout.id, paymentId: null });
    expect(storage.upload.mock.calls[0]?.[0]).toBe(metadata.objectKey);
    const audit = await fixture.admin.auditLog.findMany(); expect(audit.filter(row => row.action === "PAYMENT_RECEIPT_UPLOADED")).toHaveLength(1);
    expect(verifyAuditChain(audit).valid).toBe(true); expect(await fixture.admin.enrollmentPayment.count()).toBe(0);
  });

  it("refuses foreign checkout and spoofed image before a provider write", async () => {
    const seed = await setup(); const bob = (await createSession(fixture.bob.id, {}, fixture.runtime)).sessionToken;
    await expect(service.upload(bob, seed.input, image)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(service.upload(seed.token, seed.input, { ...image, bytes: Buffer.alloc(6000) })).rejects.toMatchObject({ code: "UPLOAD_INVALID" });
    expect(storage.upload).not.toHaveBeenCalled(); expect(await fixture.admin.paymentReceipt.count()).toBe(0);
  });

  it("retains Failed exact-key cleanup evidence after provider/compensation failure", async () => {
    const seed = await setup(); storage.upload.mockRejectedValue(new Error("private-provider-diagnostic")); storage.remove.mockRejectedValue(new Error("private-cleanup-diagnostic"));
    await expect(service.upload(seed.token, seed.input, image)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    const row = await fixture.admin.paymentReceipt.findUniqueOrThrow({ where: { operationId: seed.input.operationId } });
    expect(row).toMatchObject({ state: "FAILED", cleanupPending: true, paymentId: null });
    expect(storage.remove).toHaveBeenCalledWith(row.objectKey);
    await expect(service.upload(seed.token, seed.input, image)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    expect(storage.upload).toHaveBeenCalledTimes(1);
  });

  it("never overwrites a Pending attempt or compensates a Ready receipt", async () => {
    const seed = await setup(); const first = await service.upload(seed.token, seed.input, image);
    const row = await fixture.admin.paymentReceipt.findUniqueOrThrow({ where: { id: first.receiptId } });
    const meta = { mimeType: row.mimeType, byteSize: row.byteSize, width: row.width, height: row.height, checksum: row.checksum };
    await fixture.asUser(fixture.alice.id, async tx => {
      const values = await tx.$queryRaw<Array<{ result: { outcome: string } }>>`SELECT public.oak_payment_receipt_stage('cleanup',${seed.input.operationId}::uuid,${seed.checkout.id}::uuid,${JSON.stringify(meta)}::jsonb) AS result`;
      expect(values[0]?.result.outcome).toBe("CONFLICT");
      const pending = randomUUID();
      await tx.$queryRaw`SELECT public.oak_payment_receipt_stage('prepare',${pending}::uuid,${seed.checkout.id}::uuid,${JSON.stringify(meta)}::jsonb)`;
      const replay = await tx.$queryRaw<Array<{ result: { outcome: string } }>>`SELECT public.oak_payment_receipt_stage('prepare',${pending}::uuid,${seed.checkout.id}::uuid,${JSON.stringify(meta)}::jsonb) AS result`;
      expect(replay[0]?.result.outcome).toBe("CONFLICT");
    });
    expect(storage.remove).not.toHaveBeenCalled();
  });
});
