import type { CreateEnrollmentCheckoutRequest, EnrollmentCatalog, EnrollmentCheckout, EnrollmentOffer,
  EnrollmentPaymentHistory, EnrollmentPaymentReceipt, EnrollmentTerms, PaymentDestinationSnapshot,
  SubmitEnrollmentPaymentRequest } from "@oak/shared";
import { api, ApiClientError } from "./api";

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const invalid = (): never => { throw new ApiClientError("INVALID_RESPONSE"); };
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : invalid();
}
// PostgreSQL UUID identity is case-insensitive; normalize before deduplication/cursor comparisons.
function uuid(value: unknown): string { return typeof value === "string" && uuidPattern.test(value) ? value.toLowerCase() : invalid(); }
function text(value: unknown, max: number): string {
  return typeof value === "string" && value.length > 0 && value.length <= max && value.trim() === value ? value : invalid();
}
function integer(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647 ? value : invalid();
}
function date(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
    !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) return invalid();
  return value;
}
function bound(value: unknown, userId: string): Record<string, unknown> {
  const row = object(value);
  if (uuid(row.studentId).toLowerCase() !== uuid(userId).toLowerCase()) return invalid();
  return row;
}
function destination(value: unknown): PaymentDestinationSnapshot {
  const row = object(value);
  if (row.mode !== "synthetic" && row.mode !== "live") return invalid();
  const entry = (value: unknown) => {
    const item = object(value);
    const assetVersion = text(item.assetVersion, 64);
    if (!/^[0-9a-f]{64}$/.test(assetVersion)) return invalid();
    return { payeeName: text(item.payeeName, 200), assetVersion };
  };
  return { mode: row.mode, gcash: entry(row.gcash), qrPh: entry(row.qrPh) };
}
function terms(value: unknown): EnrollmentTerms {
  const row = object(value);
  const code = row.offerCode;
  if (code !== "MODULE_1_GROUP" && code !== "EXPERIENCED_GROUP_UNIFORM" && code !== "EXPERIENCED_GROUP_NO_UNIFORM" && code !== "EXPERIENCED_ELITE_UNIFORM" && code !== "EXPERIENCED_ELITE_NO_UNIFORM") return invalid();
  const studentType = code === "MODULE_1_GROUP" ? "newly-white-belt" : "experienced";
  const uniform = code !== "EXPERIENCED_GROUP_NO_UNIFORM" && code !== "EXPERIENCED_ELITE_NO_UNIFORM";
  const minutes = code === "EXPERIENCED_ELITE_UNIFORM" || code === "EXPERIENCED_ELITE_NO_UNIFORM" ? 60 : 90;
  if (row.studentType !== studentType || row.includesUniform !== uniform || row.currency !== "PHP" ||
    row.paidSessions !== 8 || row.bonusSessions !== 2 || row.classMinutes !== minutes) return invalid();
  return { offerCode: code, studentType, amountDueCentavos: integer(row.amountDueCentavos), currency: "PHP",
    includesUniform: uniform, paidSessions: 8, bonusSessions: 2, classMinutes: minutes };
}
function payment(value: unknown): EnrollmentPaymentReceipt {
  const row = object(value);
  if (row.status !== "Pending" && row.status !== "Confirmed" && row.status !== "Rejected") return invalid();
  if (row.method !== "gcash" && row.method !== "qr_ph") return invalid();
  if (row.version !== (row.status === "Pending" ? 1 : 2) ||
    (row.status === "Pending" && (row.decidedAt !== null || row.reason !== null))) return invalid();
  const reference = text(row.reference, 100);
  if (!/^[\x20-\x7e]+$/.test(reference)) return invalid();
  return { id: uuid(row.id), checkoutId: uuid(row.checkoutId), status: row.status, version: row.status === "Pending" ? 1 : 2,
    method: row.method, amountSentCentavos: integer(row.amountSentCentavos), reference, createdAt: date(row.createdAt),
    decidedAt: row.status === "Pending" ? null : date(row.decidedAt), reason: row.reason === null ? null : text(row.reason, 300),
    ...(row.receiptId === undefined ? {} : { receiptId: uuid(row.receiptId) }) };
}

/**
 * Validate and allowlist an untrusted catalog for exactly the current Student account.
 * @param value Decoded server response; private/extra fields are discarded.
 * @param userId Verified identity captured before request dispatch.
 * @returns Eligible versioned offers and public destination metadata, or null destination.
 * @throws ApiClientError/INVALID_RESPONSE on foreign, malformed or inconsistent data. Pure; no persistence.
 */
export function parseEnrollmentCatalog(value: unknown, userId: string): EnrollmentCatalog {
  const row = bound(value, userId);
  if (!Array.isArray(row.offers) || row.offers.length > 4) return invalid();
  const offers: EnrollmentOffer[] = row.offers.map(value => {
    const item = object(value);
    if (item.enabled !== true) return invalid();
    return { ...terms(item), id: uuid(item.id), version: integer(item.version), enabled: true };
  });
  if (new Set(offers.map(item => item.id)).size !== offers.length ||
    new Set(offers.map(item => item.offerCode)).size !== offers.length || new Set(offers.map(item => item.studentType)).size > 1) return invalid();
  return { studentId: uuid(row.studentId), offers, destination: row.destination === null ? null : destination(row.destination),
    ...(row.expiredEnrollmentDeadlineAt === undefined ? {} : { expiredEnrollmentDeadlineAt: date(row.expiredEnrollmentDeadlineAt) }) };
}

/**
 * Validate an immutable own checkout envelope before rendering amount, preferences or payee.
 * @param value Untrusted response and expected account identity.
 * @param userId Current verified Student UUID.
 * @returns Fresh allowlisted checkout; never persists it.
 * @throws ApiClientError/INVALID_RESPONSE for malformed/foreign data or invalid type/program combinations.
 */
export function parseEnrollmentCheckout(value: unknown, userId: string): EnrollmentCheckout {
  const row = object(bound(value, userId).checkout);
  const frozen = terms(row);
  if ((row.frequency !== 2 && row.frequency !== 3) || (row.availability !== "weekday" && row.availability !== "weekend") ||
    (frozen.studentType === "newly-white-belt" ? row.program !== null : !["kyorugi", "poomsae", "mixed"].includes(String(row.program)))) return invalid();
  return { ...frozen, id: uuid(row.id), frequency: row.frequency, availability: row.availability,
    program: row.program as EnrollmentCheckout["program"], destination: destination(row.destination), createdAt: date(row.createdAt) };
}

/**
 * Validate an own payment response and bind it to the checkout used in this request.
 * @param value Untrusted envelope; extras and internal authority fields are discarded.
 * @param userId Current verified Student UUID.
 * @param checkoutId Expected immutable own checkout UUID.
 * @returns Curated authoritative receipt; no request or persistence side effects.
 * @throws ApiClientError/INVALID_RESPONSE for foreign account/checkout or malformed financial/state data.
 */
export function parseEnrollmentPayment(value: unknown, userId: string, checkoutId: string): EnrollmentPaymentReceipt {
  const result = payment(bound(value, userId).payment);
  if (result.checkoutId.toLowerCase() !== uuid(checkoutId).toLowerCase()) return invalid();
  return result;
}

/**
 * Validate bounded own history and its continuation cursor, excluding private server fields.
 * @param value Untrusted response; at most 50 receipts and an optional last-item cursor.
 * @param userId Current verified Student UUID.
 * @returns Fresh own history page; no persistence or session side effects.
 * @throws ApiClientError/INVALID_RESPONSE for malformed/foreign data, duplicate IDs or invalid cursor.
 */
export function parseEnrollmentHistory(value: unknown, userId: string): EnrollmentPaymentHistory {
  const row = bound(value, userId);
  if (!Array.isArray(row.items) || row.items.length > 50) return invalid();
  const items = row.items.map(payment);
  const nextCursor = row.nextCursor === null ? null : uuid(row.nextCursor);
  if (new Set(items.map(item => item.id)).size !== items.length || (nextCursor && nextCursor !== items.at(-1)?.id)) return invalid();
  return { studentId: uuid(row.studentId), items, nextCursor };
}

/**
 * Build current-account enrollment operations on the existing single-attempt bearer transport.
 * @param request Trusted transport injection for native-free tests; defaults to the shared API client.
 * @returns Runtime-validated catalog/checkout/payment/history operations with no automatic replay.
 * @throws ApiClientError for transport/session/timeout/quota/configuration/response failures.
 * @remarks Errors retain reviewed codes and Retry-After only. Callers discard stale auth generations.
 */
export function createEnrollmentApi(request: typeof api.request = api.request) {
  return {
    catalog: async (userId: string, interactive = false) => parseEnrollmentCatalog(
      await request(`/student/training/offers${interactive ? "?activity=interactive" : ""}`, "GET"), userId),
    checkout: async (userId: string, input: CreateEnrollmentCheckoutRequest) => parseEnrollmentCheckout(
      await request("/student/enrollment/checkouts", "POST", input), userId),
    submit: async (userId: string, input: SubmitEnrollmentPaymentRequest) => parseEnrollmentPayment(
      await request("/student/payments", "POST", input), userId, input.checkoutId),
    history: async (userId: string, cursor: string | null = null, interactive = false) => {
      if (cursor !== null && !uuidPattern.test(cursor)) throw new ApiClientError("API_CONFIGURATION");
      return parseEnrollmentHistory(await request(`/student/payments?limit=20${cursor ? `&cursor=${cursor}` : ""}${interactive ? "&activity=interactive" : ""}`, "GET"), userId);
    },
  };
}

/** Current-account enrollment adapter; contains no mutable private state. */
export const enrollmentApi = createEnrollmentApi();
