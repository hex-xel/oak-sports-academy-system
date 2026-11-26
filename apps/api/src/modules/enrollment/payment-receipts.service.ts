import { createHash } from "node:crypto";
import { z } from "zod";
import type { PrismaClient, Prisma } from "@prisma/client";
import { withSession } from "../../lib/prisma.js";
import { ApiError } from "../../middleware/error-handler.js";
import { appendAudit } from "../audit/audit.service.js";
import { validateRegistrationImage, type ImageInput } from "../documents/image-validation.js";
import type { RegistrationStorage } from "../documents/storage.js";

const inputSchema = z.object({ operationId: z.string().uuid(), checkoutId: z.string().uuid() }).strict();
/** Account-bound receipt upload identity. No user ID, storage key or URL is accepted. */
export type PaymentReceiptUpload = z.infer<typeof inputSchema>;
const result = z.object({ outcome: z.enum(["OK", "READY", "CONFLICT"]), id: z.string().uuid().optional(), key: z.string().optional() }).strict();

/**
 * Authorize an own Student/Admin receipt view and audit the request before signing outside the transaction.
 * @param tx Verified restricted session transaction. @param paymentId Actual payment UUID.
 * @param role Server-selected route audience. @returns Internal exact key or null for legacy payment.
 * @throws Safe forbidden/validation failures. No provider calls; never serialize the returned key directly.
 */
export async function getPaymentReceiptKey(tx: Prisma.TransactionClient, paymentId: string, role: "STUDENT" | "ADMIN"): Promise<string | null> {
  z.string().uuid().parse(paymentId);
  const users = await tx.$queryRaw<Array<{ id: string; role: string }>>`SELECT id,role FROM public.users WHERE id=public.oak_current_user_id()`;
  const user = users[0]; if (!user || user.role !== role) throw new ApiError("FORBIDDEN");
  const payment = await tx.enrollmentPayment.findFirst({ where: { id: paymentId, ...(role === "STUDENT" ? { userId: user.id } : {}) },
    select: { receipt: { select: { objectKey: true, state: true } } } });
  if (!payment) throw new ApiError("FORBIDDEN");
  if (!payment.receipt) return null;
  if (payment.receipt.state !== "READY") throw new ApiError("ENROLLMENT_CONFLICT");
  await appendAudit(tx, { userId: user.id, action: "PAYMENT_RECEIPT_VIEW_REQUESTED", targetEntity: "Payment", targetId: paymentId, payload: {} });
  return payment.receipt.objectKey;
}

/**
 * Compose verified short transactions with image decoding/private Storage outside them.
 * @param options Trusted private Storage and optional guarded test database client.
 * @returns Authorize/upload operations; exact-key compensation never removes Ready evidence.
 * @throws Safe auth/validation/conflict/provider failures; no raw bytes or diagnostics in receipts.
 */
export function createPaymentReceiptService(options: { storage: RegistrationStorage; client?: PrismaClient }) {
  async function authorize(token: string, input: PaymentReceiptUpload) {
    const request = inputSchema.parse(input); const hash = createHash("sha256").update(token).digest("hex");
    await withSession(hash, async (tx, user) => {
      if (user.role !== "STUDENT") throw new ApiError("FORBIDDEN");
      const checkout = await tx.enrollmentCheckout.findFirst({ where: { id: request.checkoutId, userId: user.id },
        select: { id: true, purpose: true, application: { select: { status: true } } } });
      if (!checkout || checkout.purpose !== "FIRST") throw new ApiError("FORBIDDEN");
      const existing = await tx.paymentReceipt.findFirst({ where: { operationId: request.operationId, checkoutId: request.checkoutId, userId: user.id }, select: { id: true } });
      if (!existing && (checkout.application.status !== "APPROVED" ||
        await tx.enrollmentPayment.count({ where: { userId: user.id, status: "PENDING" } }) > 0 ||
        await tx.paymentReceipt.count({ where: { userId: user.id, createdAt: { gt: new Date(Date.now() - 86_400_000) } } }) >= 10)) {
        throw new ApiError("ENROLLMENT_CONFLICT");
      }
    }, options.client);
  }
  return {
    /** Authorize ownership before the HTTP handler buffers bytes. No provider work or idle renewal. */
    authorize,
    /**
     * Validate bytes, reserve once, upload privately, then re-authorize and acknowledge Ready.
     * @param token Current opaque session. @param input Immutable operation/own checkout.
     * @param content Bounded actual image bytes and untrusted MIME/extension/size declarations.
     * @returns Ready receipt ID only. @throws Safe failures; unknown attempts are never overwritten.
     */
    async upload(token: string, input: PaymentReceiptUpload, content: ImageInput): Promise<{ receiptId: string; state: "Ready" }> {
      const request = inputSchema.parse(input); await authorize(token, request);
      const image = await validateRegistrationImage(content); const hash = createHash("sha256").update(token).digest("hex");
      const metadata = { mimeType: image.mimeType, byteSize: image.byteSize, width: image.width, height: image.height, checksum: image.checksum };
      const stage = (mode: string) => withSession(hash, async (tx, user) => {
        if (user.role !== "STUDENT") throw new ApiError("FORBIDDEN");
        const rows = await tx.$queryRaw<Array<{ result: unknown }>>`SELECT public.oak_payment_receipt_stage(
          ${mode}::text,${request.operationId}::uuid,${request.checkoutId}::uuid,${JSON.stringify(metadata)}::jsonb) AS result`;
        const value = result.parse(rows[0]?.result);
        if (value.outcome === "CONFLICT" || !value.id) throw new ApiError("ENROLLMENT_CONFLICT");
        if (mode === "ready" && value.outcome === "OK") await appendAudit(tx, { userId: user.id, action: "PAYMENT_RECEIPT_UPLOADED",
          targetEntity: "PaymentReceipt", targetId: value.id, payload: { byteSize: image.byteSize } });
        return value;
      }, options.client, mode === "ready" ? "interactive" : "background");
      const prepared = await stage("prepare");
      if (!prepared.key || !prepared.id) throw new ApiError("INTERNAL_ERROR");
      const receipt = { receiptId: prepared.id, state: "Ready" as const };
      if (prepared.outcome === "READY") return receipt;
      try {
        await options.storage.upload(prepared.key, image);
        await stage("ready"); return receipt;
      } catch (failure) {
        // Ready may have committed despite a lost response. SQL refuses its deletion.
        try { const cleanup = await stage("cleanup"); if (cleanup.key) { await options.storage.remove(cleanup.key); await stage("cleaned"); } }
        catch { /* Durable Pending/Failed metadata retains any unresolved exact object. */ }
        if (failure instanceof ApiError) throw failure;
        throw new ApiError("INTERNAL_ERROR");
      }
    },
  };
}

/** Read a payment receipt through verified own/Admin authorization, with storage outside transactions and checksum/current-source recheck. No storage URL reaches clients. */
export async function readPaymentReceiptContent(token:string,paymentId:string,role:"STUDENT"|"ADMIN",storage:RegistrationStorage,client?:PrismaClient){
 async function lookup(){return withSession(createHash("sha256").update(token).digest("hex"),async tx=>{
  const key=await getPaymentReceiptKey(tx,paymentId,role);if(!key)return null;
  const payment=await tx.enrollmentPayment.findUnique({where:{id:paymentId},select:{receipt:{select:{id:true,objectKey:true,mimeType:true,byteSize:true,checksum:true,state:true}}}});
  if(!payment?.receipt||payment.receipt.objectKey!==key||payment.receipt.state!=="READY")throw new ApiError("INTERNAL_ERROR");
  return payment.receipt;
 },client,"background");}
 const before=await lookup();if(!before)return null;
 if(!storage.download)throw new ApiError("INTERNAL_ERROR");
 let image:{bytes:Buffer;mimeType:"image/png"|"image/jpeg"};
 try{image=await storage.download(before.objectKey);}catch{throw new ApiError("INTERNAL_ERROR");}
 const after=await lookup();
 if(!after||JSON.stringify(after)!==JSON.stringify(before)||image.mimeType!==before.mimeType||image.bytes.length!==before.byteSize
  ||createHash("sha256").update(image.bytes).digest("hex")!==before.checksum)throw new ApiError("INTERNAL_ERROR");
 return image;
}
