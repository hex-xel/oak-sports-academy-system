import Constants from "expo-constants";
import { isErrorCode, type RegistrationStartRequest, type RegistrationStartResponse,
  type RegistrationVerifyResponse, type RegistrationProgressResponse, type RegistrationAgreementsRequest,
  type RegistrationAgreementsResponse, type RegistrationDocumentResponse, type RegistrationDocumentSlot,
  type RegistrationSubmitRequest, type RegistrationReceipt, type RegistrationTrialSlot } from "@oak/shared";
import { ApiClientError, resolveApiUrl } from "./api";
import type { RegistrationImage } from "./registration-image";

declare const __DEV__: boolean;
const proof = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ApiClientError("INVALID_RESPONSE");
  return value as Record<string, unknown>;
};
function date(value: unknown): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new ApiClientError("INVALID_RESPONSE");
  }
  return value;
}
function token(value: unknown): string {
  if (typeof value !== "string" || !proof.test(value)) throw new ApiClientError("INVALID_RESPONSE");
  return value;
}

/**
 * Project a server real/decoy flow without I/O or retaining extra fields.
 * @param value Untrusted decoded JSON.
 * @returns Validated credential-stage proof/timing DTO.
 * @throws ApiClientError/INVALID_RESPONSE on malformed values.
 */
export function parseRegistrationFlow(value: unknown): RegistrationStartResponse {
  const row = object(value);
  if (row.next !== "verify-email" || row.delivery !== "unconfirmed" || typeof row.challengeId !== "string" || !uuid.test(row.challengeId)) {
    throw new ApiClientError("INVALID_RESPONSE");
  }
  return { registrationToken: token(row.registrationToken), challengeId: row.challengeId,
    codeExpiresAt: date(row.codeExpiresAt), resendAfter: date(row.resendAfter),
    registrationExpiresAt: date(row.registrationExpiresAt), next: "verify-email", delivery: "unconfirmed" };
}

/**
 * Project server verification only; cached email flags are never authority.
 * @param value Untrusted decoded JSON.
 * @returns Verified registration-only proof, without a login identity.
 * @throws ApiClientError/INVALID_RESPONSE on malformed values. No I/O or logging.
 */
export function parseRegistrationVerification(value: unknown): RegistrationVerifyResponse {
  const row = object(value);
  if (row.verified !== true || row.next !== "complete-profile") throw new ApiClientError("INVALID_RESPONSE");
  return { verified: true, next: "complete-profile", registrationToken: token(row.registrationToken),
    registrationExpiresAt: date(row.registrationExpiresAt) };
}

/**
 * Project bounded progress/receipt without proof, file keys or account rows.
 * @param value Untrusted decoded JSON.
 * @returns Explicit next-step DTO only.
 * @throws ApiClientError/INVALID_RESPONSE on malformed values. No I/O or logging.
 */
export function parseRegistrationProgress(value: unknown): RegistrationProgressResponse {
  const row = object(value);
  if (row.next === "verify-email" && row.verified === false) return { next: "verify-email", verified: false };
  if (row.next === "complete-profile" && row.verified === true) return { next: "complete-profile", verified: true };
  if (row.next === "await-assessment" && row.verified === true) {
    return { next: "await-assessment", verified: true, receipt: parseRegistrationReceipt(row.receipt) };
  }
  throw new ApiClientError("INVALID_RESPONSE");
}

/** Native-free transport seam; there is deliberately no session-token or invalidation adapter. */
export type RegistrationApiOptions = Readonly<{ baseUrl: () => string; fetch?: typeof fetch; timeoutMs?: number;
  uploadTimeoutMs?: number }>;

/**
 * Validate/project a final server receipt, never an assumed local success.
 * @param value Untrusted decoded response; extra private fields are discarded.
 * @returns Canonical legacy New or recorded Free Trial Scheduled receipt with valid UUID/time only.
 * @throws ApiClientError/INVALID_RESPONSE on malformed values. No I/O or logging.
 */
export function parseRegistrationReceipt(value: unknown): RegistrationReceipt {
  const row = object(value);
  if (typeof row.receiptId !== "string" || !uuid.test(row.receiptId) || (row.status !== "New" && row.status!=="Free Trial Scheduled")) throw new ApiClientError("INVALID_RESPONSE");
  return { receiptId: row.receiptId, status: row.status, submittedAt: date(row.submittedAt) };
}

/**
 * Create an independent registration JSON transport with one attempt per explicit action.
 * @param options Trusted base URL and optional test transport/deadline.
 * @returns Start/verify/resend/progress methods with runtime-validated DTOs.
 * @throws Safe ApiClientError for HTTP/network/timeout/shape failures; no raw causes.
 * @remarks Never reads or invalidates login storage, sends Bearer/cookies, logs credentials,
 * or retries mutations. The deadline includes JSON decoding; decoded text is size-checked.
 */
export function createRegistrationApi(options: RegistrationApiOptions) {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const uploadTimeoutMs = options.uploadTimeoutMs ?? 90_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 30_000) throw new ApiClientError("API_CONFIGURATION");
  if (!Number.isInteger(uploadTimeoutMs) || uploadTimeoutMs < 1_000 || uploadTimeoutMs > 120_000) throw new ApiClientError("API_CONFIGURATION");
  async function request(path: string, method: "GET" | "POST" | "PUT", body?: unknown, registrationToken?: string,
    binary?: { blob: Blob; headers: Record<string, string> }, deadline = timeoutMs): Promise<unknown> {
    const base = options.baseUrl();
    if (registrationToken !== undefined) token(registrationToken);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = async () => {
      const response = await (options.fetch ?? fetch)(`${base}/registrations/${path}`, {
        method, credentials: "omit", redirect: "error", signal: controller.signal,
        headers: { Accept: "application/json", "Content-Type": "application/json", "X-Client-Platform": "mobile",
          ...binary?.headers,
          ...(registrationToken ? { "X-Registration-Token": registrationToken } : {}) },
        ...(binary ? { body: binary.blob } : body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      let decoded: unknown;
      try {
        const text = await response.text();
        if (text.length > (path === "trial-slots" ? 65_536 : 10_240)) throw new ApiClientError("INVALID_RESPONSE");
        decoded = JSON.parse(text);
      } catch {
        if (response.ok) throw new ApiClientError("INVALID_RESPONSE", response.status);
      }
      if (!response.ok) {
        const row = decoded && typeof decoded === "object" && "code" in decoded ? decoded : null;
        throw new ApiClientError(row && isErrorCode(row.code) ? row.code : "INTERNAL_ERROR",
          response.status, response.headers.get("Retry-After"));
      }
      return decoded;
    };
    try {
      return await Promise.race([work(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new ApiClientError("TIMEOUT")); }, deadline);
      })]);
    } catch (error) {
      controller.abort();
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("NETWORK_ERROR");
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }
  return {
    /** Send only credential DTO fields; no confirmation password or authority claims. */
    start: async (input: RegistrationStartRequest) => parseRegistrationFlow(await request("start", "POST", {
      operationId: input.operationId, studentType: input.studentType, email: input.email, password: input.password,
      registrationVersion: 2,
    })),
    /** Verify once using only registration proof; does not log in the student. */
    verify: async (registrationToken: string, challengeId: string, code: string) =>
      parseRegistrationVerification(await request("verify-email", "POST", { challengeId, code }, registrationToken)),
    /** Explicit resend with a fresh operation ID; never automatically replays on failure. */
    resend: async (registrationToken: string, challengeId: string, operationId: string) =>
      parseRegistrationFlow(await request("resend-code", "POST", { challengeId, operationId }, registrationToken)),
    /** Nonrenewing server progress check; no token/profile echo is accepted. */
    current: async (registrationToken: string) => parseRegistrationProgress(await request("current", "GET", undefined, registrationToken)),
    /** List dated slots using a verified applicant proof, without login credentials. */
    trialSlots: async (registrationToken: string): Promise<RegistrationTrialSlot[]> => {
      const page = object(await request("trial-slots", "GET", undefined, registrationToken));
      if (!Array.isArray(page.slots) || page.slots.length > 200) throw new ApiClientError("INVALID_RESPONSE");
      return page.slots.map(value => {
        const slot = object(value);
        if (typeof slot.id !== "string" || !uuid.test(slot.id) ||
          typeof slot.version !== "number" || !Number.isInteger(slot.version) || slot.version < 1 || slot.version > 2_147_483_647 ||
          typeof slot.capacity !== "number" || !Number.isInteger(slot.capacity) || slot.capacity < 1 || slot.capacity > 10 ||
          typeof slot.remaining !== "number" || !Number.isInteger(slot.remaining) || slot.remaining < 0 || slot.remaining > slot.capacity ||
          typeof slot.active !== "boolean" || slot.timezone !== "Asia/Manila") throw new ApiClientError("INVALID_RESPONSE");
        const startsAt = date(slot.startsAt), endsAt = date(slot.endsAt);
        if (endsAt <= startsAt) throw new ApiClientError("INVALID_RESPONSE");
        return { id: slot.id, version: slot.version, startsAt, endsAt, capacity: slot.capacity,
          remaining: slot.remaining, active: slot.active, timezone: "Asia/Manila" as const };
      });
    },
    /** Record activity for the current draft without sending personal information. */
    touchDraft: async (registrationToken: string): Promise<void> => {
      const row = object(await request("draft-activity", "POST", undefined, registrationToken));
      if (row.recorded !== true) throw new ApiClientError("INVALID_RESPONSE");
    },
    /** Record approved consent once; retry keeps the same operation ID. */
    agreements: async (registrationToken: string, input: RegistrationAgreementsRequest): Promise<RegistrationAgreementsResponse> => {
      const row = object(await request("agreements", "POST", input, registrationToken, undefined, 30_000));
      if (typeof row.consentId !== "string" || !uuid.test(row.consentId)) throw new ApiClientError("INVALID_RESPONSE");
      return { consentId: row.consentId, acceptedAt: date(row.acceptedAt) };
    },
    /** PUT raw local bytes using only registration metadata; never multipart/base64/Bearer. */
    upload: async (registrationToken: string, input: { operationId: string; consentId: string; slot: RegistrationDocumentSlot },
      image: RegistrationImage, blob: Blob): Promise<RegistrationDocumentResponse> => {
      // Validate slot, metadata format and MIME/extension consistency before any I/O.
      // Blob size uses ±10 % tolerance vs picker-reported byteSize: React Native's XHR
      // blob materialisation can differ slightly from OS metadata (EXIF stripping etc.).
      // The server always revalidates the actual bytes; this is defence-in-depth only.
      const sizeDriftOk = Math.abs(blob.size - image.byteSize) <= image.byteSize * 0.10;
      if (!uuid.test(input.operationId) || !uuid.test(input.consentId) || !["photo2x2", "validId", "validIdBack"].includes(input.slot) ||
        blob.size < 5120 || blob.size > 5242880 || !sizeDriftOk ||
        !["image/jpeg", "image/png"].includes(image.mimeType) || !["png", "jpg", "jpeg"].includes(image.extension) ||
        (image.mimeType === "image/png") !== (image.extension === "png")) throw new ApiClientError("VALIDATION_ERROR");
      const row = object(await request(`documents/${input.slot}`, "PUT", undefined, registrationToken,
        { blob, headers: { "Content-Type": image.mimeType, "X-File-Extension": image.extension,
          "X-Registration-Operation-Id": input.operationId, "X-Registration-Consent-Id": input.consentId } }, uploadTimeoutMs));
      if (typeof row.documentId !== "string" || !uuid.test(row.documentId) || row.slot !== input.slot || row.state !== "Ready") throw new ApiClientError("INVALID_RESPONSE");
      return { documentId: row.documentId, slot: input.slot, state: "Ready" };
    },
    /** Finalize once; response alone determines success, without authenticating the account. */
    submit: async (registrationToken: string, input: RegistrationSubmitRequest) =>
      parseRegistrationReceipt(await request("submit", "POST", input, registrationToken, undefined, 30_000)),
  };
}

/** Native registration client, separate from the login client's unauthorized handler. */
export const registrationApi = createRegistrationApi({ baseUrl: () => resolveApiUrl(
  Constants.expoConfig?.extra?.["apiUrl"], process.env.EXPO_PUBLIC_API_URL,
  typeof __DEV__ !== "undefined" && __DEV__,
) });
