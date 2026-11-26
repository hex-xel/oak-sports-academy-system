import { api, ApiClientError } from "./api";
import { readRegistrationImage, type RegistrationImage } from "./registration-image";

/** Validate a short-lived private receipt URL from the trusted API; never accept a user-supplied host. */
export function privateReceiptUrl(value: unknown): { url: string; expiresAt: string } | null {
  if (!value || typeof value !== "object" || !("available" in value)) throw new ApiClientError("INVALID_RESPONSE");
  if (value.available === false) return null;
  if (value.available !== true) throw new ApiClientError("INVALID_RESPONSE");
  if (!("url" in value) || typeof value.url !== "string" || !("expiresAt" in value) || typeof value.expiresAt !== "string") throw new ApiClientError("INVALID_RESPONSE");
  let url: URL; try { url = new URL(value.url); } catch { throw new ApiClientError("INVALID_RESPONSE"); }
  const expires = Date.parse(value.expiresAt);
  if (url.protocol !== "https:" || !/^[a-z0-9]{20}\.supabase\.co$/.test(url.hostname) || url.port || url.username || url.password || url.hash || !url.searchParams.get("token") ||
    !url.pathname.startsWith("/storage/v1/object/sign/registration-documents/") || !Number.isFinite(expires) || expires <= Date.now() || expires > Date.now() + 65_000) throw new ApiClientError("INVALID_RESPONSE");
  return { url: url.toString(), expiresAt: value.expiresAt };
}

/**
 * Upload the selected local file using the original immutable operation; no automatic retry/persistence.
 * @param checkoutId Own checkout UUID. @param operationId Retained upload operation UUID. @param image Volatile local image.
 * @returns Validated Ready receipt UUID. @throws Safe transport/selection/response errors.
 */
export async function uploadPaymentReceipt(checkoutId: string, operationId: string, image: RegistrationImage): Promise<string> {
  const blob = await readRegistrationImage(image);
  const value = await api.request("/student/payment-receipts", "PUT", undefined, true,
    { blob, mimeType: image.mimeType, extension: image.extension, checkoutId, operationId });
  if (!value || typeof value !== "object" || !("state" in value) || value.state !== "Ready" || !("receiptId" in value) ||
    typeof value.receiptId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value.receiptId)) throw new ApiClientError("INVALID_RESPONSE");
  return value.receiptId;
}

/** Fetch and validate one own payment's60-second view; foreign/missing authority never produces a URL. */
export async function viewPaymentReceipt(paymentId: string) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(paymentId)) throw new ApiClientError("VALIDATION_ERROR");
  const blob=await api.paymentReceiptImage(paymentId);if(!blob)return null;
  const url=await new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();const timeout=setTimeout(()=>{reader.abort();reject(new ApiClientError("TIMEOUT"));},10_000);
    reader.onload=()=>{clearTimeout(timeout);typeof reader.result==="string"?resolve(reader.result):reject(new ApiClientError("INVALID_RESPONSE"));};
    reader.onerror=reader.onabort=()=>{clearTimeout(timeout);reject(new ApiClientError("INVALID_RESPONSE"));};reader.readAsDataURL(blob);
  });
  return {url,expiresAt:new Date(Date.now()+60_000).toISOString()};
}
