import type { PaymentOutcomeHistory, EnrollmentPaymentOutcome } from "@oak/shared";
import { api, ApiClientError } from "./api";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = (): never => { throw new ApiClientError("INVALID_RESPONSE"); };
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : invalid();
const id = (value: unknown): string => typeof value === "string" && uuid.test(value) ? value : invalid();

/**
 * Validate and allowlist one own outcome page before exposing it to the Student UI.
 * @param value Untrusted decoded response. @param userId Captured verified account UUID.
 * @returns Fresh bounded own outcomes, excluding provider/internal/private fields.
 * @throws ApiClientError/INVALID_RESPONSE for foreign identity, malformed/duplicate rows or cursor.
 * @remarks Pure; no network, persistence or session effects.
 */
export function parsePaymentOutcomes(value: unknown, userId: string): PaymentOutcomeHistory {
  const row = object(value);
  if (id(row.studentId).toLowerCase() !== id(userId).toLowerCase() || !Array.isArray(row.items) || row.items.length > 50) return invalid();
  const items: EnrollmentPaymentOutcome[] = row.items.map(value => {
    const item = object(value);
    if ((item.status !== "Confirmed" && item.status !== "Rejected") || typeof item.createdAt !== "string" ||
      !Number.isFinite(Date.parse(item.createdAt)) || new Date(item.createdAt).toISOString() !== item.createdAt) return invalid();
    const purpose = item.purpose;
    if (purpose !== undefined && purpose !== "FIRST" && purpose !== "RENEWAL") return invalid();
    return { id: id(item.id), paymentId: id(item.paymentId), status: item.status, createdAt: item.createdAt,
      ...(purpose === undefined ? {} : { purpose }) };
  });
  const nextCursor = row.nextCursor === null ? null : id(row.nextCursor);
  if (new Set(items.map(item => item.id.toLowerCase())).size !== items.length ||
    new Set(items.map(item => item.paymentId.toLowerCase())).size !== items.length ||
    (nextCursor && nextCursor !== items.at(-1)?.id)) return invalid();
  return { studentId: id(row.studentId), items, nextCursor };
}

/**
 * Fetch own outcomes once with bounded pagination and the existing token/timeout/401 transport.
 * @param userId Captured account. @param cursor Own continuation UUID, or null for refresh.
 * @param interactive Explicit user refresh/load-more only; initial load is background.
 * @param request Test transport injection; defaults to the shared authenticated API.
 * @returns Runtime-validated own page. @throws Safe ApiClientError; no automatic retry or persistence.
 */
export async function fetchPaymentOutcomes(userId: string, cursor: string | null = null, interactive = false,
  request: typeof api.request = api.request): Promise<PaymentOutcomeHistory> {
  if (cursor !== null && !uuid.test(cursor)) throw new ApiClientError("API_CONFIGURATION");
  return parsePaymentOutcomes(await request(`/student/notifications?limit=20${cursor ? `&cursor=${cursor}` : ""}${interactive ? "&activity=interactive" : ""}`, "GET"), userId);
}
