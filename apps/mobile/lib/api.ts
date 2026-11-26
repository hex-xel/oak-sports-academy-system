import Constants from "expo-constants";
import { isErrorCode, type ErrorCode, type LoginRequest } from "@oak/shared";
import { getSessionToken } from "./token-store";

// Supplied by Metro; declaring locally also permits native-free contract typechecks.
declare const __DEV__: boolean;

/** Local transport/configuration failures are distinct from reviewed server codes. */
export type ClientErrorCode = ErrorCode | "NETWORK_ERROR" | "TIMEOUT" | "INVALID_RESPONSE" | "API_CONFIGURATION" | "STALE_REQUEST";

/** Safe client failure; never retains response text, request data or native causes. */
export class ApiClientError extends Error {
  /** Builds static feedback with HTTP status and the server's retry interval only. */
  constructor(readonly code: ClientErrorCode, readonly status = 0, readonly retryAfter: string | null = null) {
    super(code === "TIMEOUT" ? "The request timed out. Please try again."
      : code === "NETWORK_ERROR" ? "Unable to connect. Check your connection and try again."
      : "The request could not be completed. Please try again.");
    this.name = "ApiClientError";
  }
}

/**
 * Resolves an explicit API base, allowing an HTTP LAN override only in development.
 * @param configured Expo extra.apiUrl including /api/v1.
 * @param override Public development URL, never a credential or secret.
 * @param development Whether this is a development bundle.
 * @returns Validated base without a trailing slash.
 * @throws ApiClientError on missing, credential-bearing or unsafe URLs; no I/O.
 */
export function resolveApiUrl(configured: unknown, override: unknown, development: boolean): string {
  try {
    const value = development && override ? override : configured;
    if (typeof value !== "string" || value.includes("$") || value.trim() !== value) throw 0;
    const url = new URL(value);
    if ((url.protocol !== "https:" && !(development && url.protocol === "http:")) ||
      url.username || url.password || url.search || url.hash || url.pathname.replace(/\/$/, "") !== "/api/v1") throw 0;
    return url.toString().replace(/\/$/, "");
  } catch { throw new ApiClientError("API_CONFIGURATION"); }
}

/** Trusted runtime adapters; injection permits native-free tests without new dependencies. */
export type ApiClientOptions = Readonly<{
  baseUrl: () => string;
  fetch?: typeof fetch;
  readToken?: () => Promise<string | null>;
  timeoutMs?: number;
}>;
/** Reviewed binary intents; exact route/header identity is enforced before transport. */
type PrivateImageUpload = { blob: Blob; mimeType: "image/png" | "image/jpeg"; extension: "png" | "jpg" | "jpeg"; operationId: string } &
  ({ checkoutId: string; renewal?: boolean; attendanceId?: never; attendanceVersion?: never; profilePhoto?:never } |
   { attendanceId: string; attendanceVersion: number; checkoutId?: never; renewal?: never; profilePhoto?:never } |
   { profilePhoto:true;checkoutId?:never;renewal?:never;attendanceId?:never;attendanceVersion?:never });

/**
 * Creates a JSON client plus fixed authenticated receipt/absence-image exceptions, without replay.
 * @param options Trusted configuration and optional test adapters (1–30 second timeout).
 * @returns login/session/logout plus a generic validated-path JSON request.
 * @throws ApiClientError for config/network/HTTP/decoding failures; storage errors propagate.
 * @remarks Only authenticated calls read SecureStore. No cookies, logging or mutation
 * retry; callers explicitly retry after cold starts/Retry-After. Includes body decoding
 * in the timeout. A response remains unknown until the caller validates it at runtime.
 */
export function createApiClient(options: ApiClientOptions) {
  let unauthorized: (() => () => Promise<void>) | undefined;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 30_000) throw new ApiClientError("API_CONFIGURATION");
  async function request(path: string, method: "GET" | "POST" | "PUT" | "PATCH", body?: unknown, authenticated = true,
    binary?: PrivateImageUpload, download = false, isCurrent?:()=>boolean): Promise<unknown> {
    if(isCurrent && !isCurrent()) throw new ApiClientError("STALE_REQUEST");
    if (download && (method !== "GET" || !authenticated || body !== undefined || binary ||
      !(path === "/student/profile/photo" || /^\/student\/payments\/[0-9a-f-]{36}\/receipt\/content$/.test(path) || /^\/student\/profile\/valid-id\/(front|back)$/.test(path) || /^\/student\/attendance\/evidence\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/content$/i.test(path)))) {
      throw new ApiClientError("API_CONFIGURATION");
    }
    const validId = (value: unknown) => typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
    if (method === "PATCH" && (path !== "/student/profile" || !authenticated || body === undefined || binary)) {
      throw new ApiClientError("API_CONFIGURATION");
    }
    if (method === "PUT" && (!binary || path !== "/student/payment-receipts" || !authenticated || body !== undefined)) throw new ApiClientError("API_CONFIGURATION");
    if (binary && (!authenticated || body !== undefined ||
      (binary.profilePhoto === true ? method !== "POST" || path !== "/student/profile/photo/upload" || binary.checkoutId!==undefined || binary.attendanceId!==undefined || binary.renewal!==undefined || binary.attendanceVersion!==undefined
        : binary.attendanceId !== undefined ? method !== "POST" || !validId(binary.attendanceId) || path !== `/student/attendance/${binary.attendanceId}/evidence` ||
        !Number.isInteger(binary.attendanceVersion) || binary.attendanceVersion < 1 || binary.attendanceVersion > 2_147_483_647
        : !validId(binary.checkoutId) || (binary.renewal === true ? method !== "POST" || path !== `/student/renewals/${binary.checkoutId}/receipt` : method !== "PUT" || path !== "/student/payment-receipts")) ||
      binary.blob.size < 5120 || binary.blob.size > 5242880 || !validId(binary.operationId) ||
      !["image/png", "image/jpeg"].includes(binary.mimeType) || !["png", "jpg", "jpeg"].includes(binary.extension) ||
      (binary.mimeType === "image/png") !== (binary.extension === "png"))) throw new ApiClientError("VALIDATION_ERROR");
    // Only reviewed own-account refresh/keyset queries are allowed. Do not allow
    // arbitrary query strings, target identities, credentials or external URLs.
    const ownHistoryPath = /^\/student\/(?:payments|notifications|attendance\/notifications|module-3\/schedule\/changes)\?limit=(?:[1-9]|[1-4]\d|50)(?:&cursor=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})?(?:&activity=interactive)?$/i;
    const ownModuleProgressPath = /^\/student\/training\/progress\?limit=20(?:&cursor=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})?(?:&activity=interactive)?$/i;
    const ownModuleChoicePath = /^\/student\/training\/(?:module-results\/[0-9a-f-]{36}\/choice|module-choice-operations\/[0-9a-f-]{36})\?activity=(?:background|interactive)$/i;
    const ownModuleChecklistPath = /^\/student\/training\/module-results\?limit=20&activity=(?:background|interactive)(?:&cursor=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})?$/i;
    const ownSchedulePath = /^\/student\/schedule\?from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}&limit=50(?:&cursor=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})?(?:&activity=interactive)?$/i;
    const ownEvaluationPath = /^\/student\/module-3\/schedule\?from=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z&to=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z&limit=20(?:&cursor=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})?(?:&activity=interactive)?$/i;
    const ownAttendancePath = /^\/student\/attendance(?:\/summary\?from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}|\?from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}&filter=(?:all|present|absent|unmarked)&limit=50(?:&cursor=[A-Za-z0-9_-]{1,2048})?)(?:&activity=interactive)?$/;
    const ownAbsenceDetail = /^\/student\/attendance\/requests\/[0-9a-f-]{36}\?limit=20(?:&cursor=[0-9a-f-]{36})?(?:&activity=interactive)?$/i;
    const ownEvidenceStatus = /^\/student\/attendance\/[0-9a-f-]{36}\/evidence\/operations\/[0-9a-f-]{36}\?version=[1-9]\d{0,9}$/i;
    if (!/^\/[a-zA-Z0-9/_-]+$/.test(path) && path !== "/student/home?activity=interactive" &&
      path !== "/student/training/offers?activity=interactive" && path !== "/student/renewals/eligibility?activity=interactive" && !/^\/student\/renewals\/payments\?limit=20(?:&cursor=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})?$/i.test(path) && !ownHistoryPath.test(path) && !ownModuleProgressPath.test(path) && !ownModuleChecklistPath.test(path) && !ownModuleChoicePath.test(path) && !ownSchedulePath.test(path) && !ownEvaluationPath.test(path) && !ownAttendancePath.test(path) && !ownAbsenceDetail.test(path) && !ownEvidenceStatus.test(path) && !/^\/student\/schedule\/changes\?limit=20(?:&cursor=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})?(?:&activity=interactive)?$/i.test(path)) {
      throw new ApiClientError("API_CONFIGURATION");
    }
    const base = options.baseUrl();
    const rejectSession = authenticated ? unauthorized?.() : undefined;
    const invalidate = () => {
      // Cleanup may queue behind restoration, which is awaiting this request.
      // Hide identity synchronously, but never await that queue from transport.
      void rejectSession?.().catch(() => { /* Auth state exposes secure cleanup failure. */ });
    };
    const token = authenticated ? await (options.readToken ?? getSessionToken)() : null;
    if(isCurrent && !isCurrent()) throw new ApiClientError("STALE_REQUEST");
    if (authenticated && (!token || !/^[A-Za-z0-9._~+/-]+=*$/.test(token))) {
      invalidate();
      throw new ApiClientError("UNAUTHENTICATED", 401);
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ApiClientError("TIMEOUT"));
      }, binary ? 30_000 : timeoutMs);
    });
    const run = async (): Promise<unknown> => {
      const response = await (options.fetch ?? fetch)(`${base}${path}`, {
        method, signal: controller.signal, credentials: "omit", redirect: "error",
        headers: { Accept: download ? "image/png,image/jpeg" : "application/json", "Content-Type": binary?.mimeType ?? "application/json",
          ...(binary ? { "X-File-Extension": binary.extension, ...(binary.profilePhoto === true ? {"X-Photo-Operation-Id":binary.operationId} : binary.attendanceId !== undefined ?
            { "X-Evidence-Operation-Id": binary.operationId, "X-Attendance-Version": String(binary.attendanceVersion) }
            : { "X-Receipt-Operation-Id": binary.operationId, ...(binary.renewal ? {} : { "X-Checkout-Id": binary.checkoutId }) }) } : {}),
          ...(path === "/auth/login" || path.startsWith("/auth/recovery/") ? { "X-Client-Platform": "mobile" } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(binary ? { body: binary.blob } : body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (path === "/auth/logout" && response.ok && response.status !== 204) {
        throw new ApiClientError("INVALID_RESPONSE", response.status);
      }
      if (response.ok && download && response.status === 204) return null;
      if (response.ok && download) {
        const mime = response.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
        const length = response.headers.get("Content-Length");
        if ((mime !== "image/png" && mime !== "image/jpeg") ||
          (length !== null && (!/^\d+$/.test(length) || Number(length) > 5_242_880))) throw new ApiClientError("INVALID_RESPONSE");
        const image = await response.blob();
        if (image.size < 5120 || image.size > 5_242_880 || image.type !== mime) throw new ApiClientError("INVALID_RESPONSE");
        return image;
      }
      let decoded: unknown;
      if (response.status !== 204) {
        try { decoded = await response.json(); }
        catch {
          if (response.ok) throw new ApiClientError("INVALID_RESPONSE", response.status);
        }
      }
      if (!response.ok) {
        const code = decoded && typeof decoded === "object" && "code" in decoded && isErrorCode(decoded.code)
          ? decoded.code : "INTERNAL_ERROR";
        throw new ApiClientError(code, response.status, response.headers.get("Retry-After"));
      }
      return decoded;
    };
    try { return await Promise.race([run(), deadline]); }
    catch (error) {
      if (error instanceof ApiClientError && error.status === 401) invalidate();
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError("NETWORK_ERROR");
    } finally { clearTimeout(timer); }
  }
  return {
    /** Registers a provider-owned request-generation capture; cleanup only removes this registration. */
    setUnauthorizedHandler: (handler: () => () => Promise<void>) => {
      unauthorized = handler;
      return () => { if (unauthorized === handler) unauthorized = undefined; };
    },
    request,
    /** Read the current Student's own photo through authenticated binary transport; 204 means no upload. */
    profilePhoto: () => request("/student/profile/photo", "GET", undefined, true, undefined, true) as Promise<Blob | null>,
    /** Read private own-payment image bytes through the API, with no provider URL or disk persistence. */
    paymentReceiptImage: (id:string) => request(`/student/payments/${id}/receipt/content`,"GET",undefined,true,undefined,true) as Promise<Blob|null>,
    /** Read only a current-account submitted ID side; private image bytes are never persisted. */
    validIdImage: (side:"front"|"back") => request(`/student/profile/valid-id/${side}`, "GET", undefined, true, undefined, true) as Promise<Blob|null>,
    /** Download only own attendance evidence through the authenticated timeout/401 boundary; never persists bytes. */
    attendanceEvidence: (evidenceId: string) => request(`/student/attendance/evidence/${evidenceId}/content`, "GET", undefined, true, undefined, true) as Promise<Blob>,
    login: (credentials: LoginRequest) => request("/auth/login", "POST", {
      email: credentials.email, password: credentials.password,
    }, false),
    session: () => request("/auth/session", "GET"),
    logout: () => request("/auth/logout", "POST"),
  };
}

/** Native client; configuration is resolved on demand, never by contacting a database. */
export const api = createApiClient({ baseUrl: () => resolveApiUrl(
  Constants.expoConfig?.extra?.["apiUrl"], process.env.EXPO_PUBLIC_API_URL,
  typeof __DEV__ !== "undefined" && __DEV__,
) });
