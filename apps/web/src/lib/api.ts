/**
 * Shared typed API client for Next.js Route Handlers (server-side BFF layer).
 *
 * Usage rules:
 * - This module is ONLY imported from Route Handlers and Server Components.
 *   It must NEVER be imported in Client Components or browser-side code.
 * - All requests target API_INTERNAL_URL (server-to-server), never the browser-visible base.
 * - The Bearer token extracted from the oak_admin_session cookie is forwarded here;
 *   it is never stored in localStorage or returned to the browser as JSON.
 * - Response bodies are limited to prevent unbounded memory use; adjust per-route if needed.
 */

// Next.js bundler resolution: no .js extension needed for path-alias imports.
import type {
  AdminDocumentSignedUrlResponse,
  AdminLoginResponse,
  AdminRegistrationDetail,
  AdminRegistrationListResponse,
  AdminSessionResponse,
  ApiErrorResponse,
  AssessmentDecisionRequest,
  AssessmentDecisionResponse,
  NotificationRetryResponse,
  ScheduleTrialRequest,
  ScheduleTrialResponse,
  AdminPaymentDetail,
  AdminPaymentQueue,
  DecideEnrollmentPaymentRequest,
  PaymentOutcomeDeliveryStatus,
} from "@shared/index";

/**
 * Read a bounded Admin reconciliation page through the fixed internal API.
 * @param token Server-only HttpOnly session token; never returned or logged.
 * @param query Allowlisted validated search/status/cursor/limit/activity parameters.
 * @returns Safe API result; throws on network/timeout/invalid response. Read-only.
 */
export function apiListPayments(token: string, query: URLSearchParams): Promise<ApiResult<AdminPaymentQueue>> {
  return callApi<AdminPaymentQueue>(`/api/v1/admin/payments?${query.toString()}`, {
    method: "GET", cache: "no-store", headers: { Authorization: `Bearer ${token}` },
  });
}

/**
 * Read an actual payment without exposing credentials or selecting an arbitrary upstream.
 * @param token Server-only session token. @param id Validated UUID.
 * @param interactive Whether this is a successful explicit refresh rather than initial/background read.
 * @returns Allowlisted detail result; throws on transport failure. No business writes.
 */
export function apiPaymentDetail(token: string, id: string, interactive = false): Promise<ApiResult<AdminPaymentDetail>> {
  return callApi<AdminPaymentDetail>(`/api/v1/admin/payments/${encodeURIComponent(id)}?activity=${interactive ? "interactive" : "background"}`, {
    method: "GET", cache: "no-store", headers: { Authorization: `Bearer ${token}` },
  });
}

/**
 * Send one explicitly confirmed, versioned Admin decision to a fixed target.
 * @param token Server-only session token. @param id Validated target UUID.
 * @param body Strict API-validated decision with stable operation UUID, never client grant terms.
 * @returns Authoritative receipt after commit; transport failure is an uncertain result, not rollback proof.
 * @throws On timeout/network/invalid response. Never automatically retries a decision.
 */
export function apiDecidePayment(token: string, id: string, body: DecideEnrollmentPaymentRequest): Promise<ApiResult<AdminPaymentDetail>> {
  return callApi<AdminPaymentDetail>(`/api/v1/admin/payments/${encodeURIComponent(id)}/decision`, {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  }, 25_000);
}

/**
 * Retry only a matching outcome delivery using the current Admin session; never repeats a decision.
 * @param token Server-only token. @param id Payment UUID. @param deliveryId Actual linked delivery UUID.
 * @returns Truthful provider acceptance/status result; throws on transport failure, never auto-retries.
 */
export function apiRetryPaymentEmail(token: string, id: string, deliveryId: string): Promise<ApiResult<PaymentOutcomeDeliveryStatus>> {
  return callApi<PaymentOutcomeDeliveryStatus>(`/api/v1/admin/payments/${encodeURIComponent(id)}/notifications/${encodeURIComponent(deliveryId)}/retry`, {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: "{}",
  });
}

/** Maximum response body size accepted from the Express API (256 KiB). */
const MAX_RESPONSE_BYTES = 256 * 1024;

/**
 * Resolve the internal API base URL from the environment.
 * Throws a configuration error at request time (not at import time) so the app still starts.
 *
 * @returns Trimmed internal base URL with no trailing slash.
 * @throws Error if API_INTERNAL_URL is missing or empty (server misconfiguration).
 */
function resolveApiBase(): string {
  const base = process.env["API_INTERNAL_URL"]?.trim();
  if (!base) {
    throw new Error(
      "API_INTERNAL_URL is not configured. Set it in .env.local to the Express API internal origin.",
    );
  }
  return base.replace(/\/$/, "");
}

/** Strongly-typed JSON response union; either the expected payload or an API error. */
export type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: ApiErrorResponse; retryAfter?: string };

/**
 * Forward a proxied request to the Express API and parse the JSON response.
 *
 * Security guarantees:
 * - `url` is constructed from a server-controlled base + a fixed path; never from request input.
 * - `headers` forwarding is explicit and allowlisted; no raw request header passthrough.
 * - Response body is consumed with a size guard to prevent memory exhaustion.
 *
 * @param path   Express API path, starting with "/" (e.g., "/api/v1/auth/admin/login").
 * @param init   Fetch init options (method, headers, body).
 * @param timeoutMs Bounded1–30second deadline; defaults10seconds, payment decisions use25seconds.
 * @returns Typed result discriminating success vs. API error.
 * @throws On network failure, timeout or body size limit — the caller should catch and return 502.
 */
export async function callApi<T>(
  path: string,
  init: RequestInit,
  timeoutMs = 10_000,
): Promise<ApiResult<T>> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30_000) throw new Error("Invalid API deadline.");
  const base = resolveApiBase();
  const response = await fetch(`${base}${path}`, {
    ...init,
    // Payment decisions include a post-commit email attempt; their caller supplies
    // a bounded25-second deadline. Other requests retain the10-second deadline.
    signal: AbortSignal.timeout(timeoutMs),
  });

  // Guard response body size before parsing to prevent memory exhaustion.
  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (contentLength > MAX_RESPONSE_BYTES) {
    throw new Error(`API response body too large (${contentLength} bytes) for path ${path}`);
  }

  // Treat no-content responses (204) as a successful empty payload.
  if (response.status === 204) {
    return { ok: true, status: 204, data: undefined as unknown as T };
  }

  const text = await response.text();
  // Guard text length after reading (content-length may be absent or spoofed).
  if (text.length > MAX_RESPONSE_BYTES) {
    throw new Error(`API response body exceeded size limit for path ${path}`);
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Non-JSON response from API (status ${response.status}) for path ${path}`);
  }

  if (response.ok) {
    return { ok: true, status: response.status, data: json as T };
  }
  const retryAfter = response.headers.get("retry-after");
  return { ok: false, status: response.status, error: json as ApiErrorResponse,
    ...(retryAfter && /^\d{1,5}$/.test(retryAfter) ? { retryAfter } : {}) };
}

// ─── Typed helper exports ──────────────────────────────────────────────────────

/**
 * Call POST /api/v1/auth/admin/login.
 * Returns the parsed AdminLoginResponse or an ApiErrorResponse on failure.
 *
 * @param credentials JSON body with { email, password }.
 * @returns Typed discriminated result.
 */
export async function apiAdminLogin(
  credentials: { email: string; password: string },
): Promise<ApiResult<AdminLoginResponse>> {
  return callApi<AdminLoginResponse>("/api/v1/auth/admin/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(credentials),
  });
}

/**
 * Call GET /api/v1/auth/admin/session, forwarding the Admin session token as Bearer.
 * Used by the BFF session Route Handler after extracting the token from the cookie.
 *
 * @param token Opaque session token read from the oak_admin_session cookie.
 * @returns Typed discriminated result.
 */
export async function apiAdminSession(
  token: string,
): Promise<ApiResult<AdminSessionResponse>> {
  return callApi<AdminSessionResponse>("/api/v1/auth/admin/session", {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
}

/**
 * Call POST /api/v1/auth/admin/logout, forwarding the Admin session token as Bearer.
 * Used by the BFF logout Route Handler after extracting the token from the cookie.
 *
 * @param token Opaque session token read from the oak_admin_session cookie.
 * @returns Typed discriminated result (204 success or error).
 */
export async function apiAdminLogout(
  token: string,
): Promise<ApiResult<void>> {
  return callApi<void>("/api/v1/auth/admin/logout", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
}

/**
 * Call GET /api/v1/admin/registrations with optional search, status filter, and pagination.
 * 
 * @param token Opaque session token from HttpOnly cookie.
 * @param query Query parameters (search, status, cursor, limit).
 * @returns Bounded paginated list of registration summaries.
 */
export async function apiListRegistrations(
  token: string,
  query: {
    search?: string | undefined;
    status?: string | undefined;
    trialQueue?: string | undefined;
    enrollmentQueue?: string | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  } = {},
): Promise<ApiResult<AdminRegistrationListResponse>> {
  const params = new URLSearchParams();
  if (query.search?.trim()) params.set("search", query.search.trim());
  if (query.status && query.status !== "All statuses") params.set("status", query.status);
  if (query.trialQueue) params.set("trialQueue", query.trialQueue);
  if (query.enrollmentQueue) params.set("enrollmentQueue", query.enrollmentQueue);
  if (query.cursor) params.set("cursor", query.cursor);
  if (query.limit) params.set("limit", String(query.limit));

  const qs = params.toString();
  const path = `/api/v1/admin/registrations${qs ? `?${qs}` : ""}`;
  return callApi<AdminRegistrationListResponse>(path, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
}

/**
 * Call GET /api/v1/admin/registrations/:id to retrieve full application details.
 * 
 * @param token Opaque session token from HttpOnly cookie.
 * @param applicationId Target application UUID.
 * @returns Comprehensive details including profile, consents, attached documents, trial, and deliveries.
 */
export async function apiGetRegistrationDetail(
  token: string,
  applicationId: string,
): Promise<ApiResult<AdminRegistrationDetail>> {
  return callApi<AdminRegistrationDetail>(`/api/v1/admin/registrations/${applicationId}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
}

/**
 * Call GET /api/v1/admin/registrations/:id/documents/:documentId to generate a 60-second signed URL.
 * 
 * @param token Opaque session token from HttpOnly cookie.
 * @param applicationId Application UUID.
 * @param documentId Document UUID.
 * @returns Short-lived signed URL for private document viewing.
 */
export async function apiGetDocumentSignedUrl(
  token: string,
  applicationId: string,
  documentId: string,
): Promise<ApiResult<AdminDocumentSignedUrlResponse>> {
  return callApi<AdminDocumentSignedUrlResponse>(
    `/api/v1/admin/registrations/${applicationId}/documents/${documentId}`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    },
  );
}

/**
 * Call POST /api/v1/admin/registrations/:id/trial to schedule a free trial assessment.
 * 
 * @param token Opaque session token from HttpOnly cookie.
 * @param applicationId Target application UUID.
 * @param body Validated trial scheduling parameters.
 * @returns Transitioned trial and delivery intent status.
 */
export async function apiScheduleTrial(
  token: string,
  applicationId: string,
  body: ScheduleTrialRequest,
): Promise<ApiResult<ScheduleTrialResponse>> {
  return callApi<ScheduleTrialResponse>(`/api/v1/admin/registrations/${applicationId}/trial`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

/**
 * Call POST /api/v1/admin/registrations/:id/decision to record an APPROVE or REJECT decision.
 * 
 * @param token Opaque session token from HttpOnly cookie.
 * @param applicationId Target application UUID.
 * @param body Validated decision parameters.
 * @returns Transitioned application status, activated account state, and delivery intent.
 */
export async function apiRecordDecision(
  token: string,
  applicationId: string,
  body: AssessmentDecisionRequest,
): Promise<ApiResult<AssessmentDecisionResponse>> {
  return callApi<AssessmentDecisionResponse>(`/api/v1/admin/registrations/${applicationId}/decision`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

/**
 * Call POST /api/v1/admin/registrations/:id/emails/:deliveryId/retry to explicitly retry notification send.
 * 
 * @param token Opaque session token from HttpOnly cookie.
 * @param applicationId Target application UUID.
 * @param deliveryId Target email_deliveries UUID.
 * @returns Updated delivery state and provider receipt ID.
 */
export async function apiRetryNotification(
  token: string,
  applicationId: string,
  deliveryId: string,
): Promise<ApiResult<NotificationRetryResponse>> {
  return callApi<NotificationRetryResponse>(
    `/api/v1/admin/registrations/${applicationId}/emails/${deliveryId}/retry`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    },
  );
}

/**
 * Fetch one fixed Admin evidence-content endpoint using the server-only token/base.
 * @param token Verified server-side session token. @param evidenceId Submitted evidence UUID.
 * @returns Upstream response whose consumption shares a10-second abort deadline.
 * @throws Invalid identity or fetch/timeout error; caller returns static safe feedback. No retry/cache or client token exposure.
 */
export function apiAbsenceEvidenceContent(token: string, evidenceId: string): Promise<Response> {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(evidenceId)) throw new Error("Invalid evidence identity.");
  return fetch(`${resolveApiBase()}/api/v1/admin/attendance/evidence/${evidenceId}/content`, {
    method: "GET", cache: "no-store", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(10_000), headers: { Authorization: `Bearer ${token}` },
  });
}

/** Fetch a private renewal receipt through the authenticated API with a bounded deadline. */
export function apiRenewalReceiptContent(token: string, id: string): Promise<Response> {
  return fetch(`${resolveApiBase()}/api/v1/admin/renewals/receipts/${encodeURIComponent(id)}/content`, {
    headers: { Authorization: `Bearer ${token}` }, cache: "no-store",
    redirect: "error", signal: AbortSignal.timeout(10_000),
  });
}

/** Fetch Admin-authorized receipt bytes from the fixed API path; no arbitrary storage URL is followed. */
export function apiPaymentReceiptContent(token:string,id:string):Promise<Response>{
 return fetch(`${resolveApiBase()}/api/v1/admin/payments/${encodeURIComponent(id)}/receipt/content`,{
  headers:{Authorization:`Bearer ${token}`},cache:"no-store",redirect:"error",signal:AbortSignal.timeout(10_000)});
}
