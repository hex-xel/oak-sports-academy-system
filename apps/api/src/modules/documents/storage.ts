import {createLocalRegistrationStorage} from "./local-storage.js";
import { ApiError } from "../../middleware/error-handler.js";
import { IMAGE_LIMITS, type ValidatedImage } from "./image-validation.js";

const bucket = "registration-documents";
const keyPattern = /^(?:absence\/)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg)$/;

/** Trusted backend-only storage boundary; never accept an arbitrary client key or URL. */
export type RegistrationStorage = Readonly<{
  upload: (objectKey: string, image: ValidatedImage) => Promise<void>;
  remove: (objectKey: string) => Promise<void>;
  createSignedUrl?: (objectKey: string, expiresInSeconds?: number) => Promise<string>;
  /** Backend-only bounded content for DB-authorized evidence; no public URL or bearer capability returned. */
  download?: (objectKey: string) => Promise<{ bytes: Buffer; mimeType: "image/png" | "image/jpeg" }>;
}>;

/** Private HTTP adapter configuration. The secret must never reach Prisma/browser/mobile. */
export type RegistrationStorageOptions = Readonly<{ url: string; secretKey: string; fetch?: typeof fetch; timeoutMs?: number }>;

function unavailable(): ApiError { return new ApiError("INTERNAL_ERROR"); }

async function json(response: Response): Promise<unknown> {
  if (!response.ok || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "") || !response.body) {
    await response.body?.cancel(); throw unavailable();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength;
      if (size > 16 * 1024) { await reader.cancel(); throw unavailable(); }
      chunks.push(part.value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } finally { reader.releaseLock(); }
}

/**
 * Construct bounded REST access to the one private registration bucket.
 * @param options Project HTTPS origin, server-only sb_secret key and optional test transport.
 * @returns Upload-without-upsert and single exact-object deletion; no public/signed URLs.
 * @throws Static configuration errors; safe ApiError on provider/response/deadline failure.
 * @remarks No I/O at construction. Each upload verifies bucket privacy/limits first.
 * Fetch and response consumption share a deadline; no retries, redirects or raw logging.
 * Supabase secret keys go in apikey, not a fabricated user JWT Authorization header:
 * https://supabase.com/docs/guides/api/api-keys
 */
export function createPrivateRegistrationStorage(options: RegistrationStorageOptions): RegistrationStorage {
  if (options.url === "offline://defense") return createLocalRegistrationStorage();
  let origin: string;
  try {
    const url = new URL(options.url);
    if (url.protocol !== "https:" || !/^[a-z0-9]{20}\.supabase\.co$/.test(url.hostname) ||
      url.port || url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      !/^sb_secret_[A-Za-z0-9_-]{16,256}$/.test(options.secretKey)) throw 0;
    origin = url.origin;
  } catch { throw new Error("Registration Storage configuration is invalid."); }
  const timeoutMs = options.timeoutMs ?? 8_000;
  const fetcher = options.fetch ?? globalThis.fetch;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10_000 || typeof fetcher !== "function") {
    throw new Error("Registration Storage transport is invalid.");
  }
  async function request(path: string, method: string, body?: NonNullable<RequestInit["body"]>, mime = "application/json"): Promise<unknown> {
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = (async () => {
        const response = await fetcher(`${origin}/storage/v1/${path}`, { method, redirect: "error", credentials: "omit",
          signal: controller.signal, headers: { apikey: options.secretKey, "Content-Type": mime, "x-upsert": "false" },
          ...(body === undefined ? {} : { body }) });
        return json(response);
      })();
      return await Promise.race([work, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(unavailable()); }, timeoutMs);
      })]);
    } catch { throw unavailable(); }
    finally { if (timer) clearTimeout(timer); controller.abort(); }
  }
  return Object.freeze({
    /** Download one exact authorized key with shared size/deadline ceilings and no redirect. */
    async download(objectKey: string): Promise<{ bytes: Buffer; mimeType: "image/png" | "image/jpeg" }> {
      if (!keyPattern.test(objectKey)) throw unavailable();
      const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const work = (async (): Promise<{ bytes: Buffer; mimeType: "image/png" | "image/jpeg" }> => {
          const response = await fetcher(`${origin}/storage/v1/object/authenticated/${bucket}/${objectKey}`, {
            method: "GET", redirect: "error", credentials: "omit", signal: controller.signal, headers: { apikey: options.secretKey } });
          const mimeType = response.headers.get("content-type")?.split(";")[0];
          if (!response.ok || !response.body || (mimeType !== "image/png" && mimeType !== "image/jpeg")) { await response.body?.cancel(); throw unavailable(); }
          const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
          try { while (true) { const part = await reader.read(); if (part.done) break;
            size += part.value.byteLength; if (size > IMAGE_LIMITS.maxBytes) { await reader.cancel(); throw unavailable(); } chunks.push(part.value);
          } } finally { reader.releaseLock(); }
          if (size < IMAGE_LIMITS.minBytes) throw unavailable();
          return { bytes: Buffer.concat(chunks), mimeType };
        })();
        return await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); reject(unavailable()); }, timeoutMs); })]);
      } catch { throw unavailable(); }
      finally { clearTimeout(timer); controller.abort(); }
    },
    /** Verify privacy/limits, then create only this exact reserved object; never overwrite. */
    async upload(objectKey: string, image: ValidatedImage): Promise<void> {
      if (!keyPattern.test(objectKey) || !Buffer.isBuffer(image.bytes) || image.bytes.length !== image.byteSize ||
        image.byteSize < IMAGE_LIMITS.minBytes || image.byteSize > IMAGE_LIMITS.maxBytes ||
        !["image/png", "image/jpeg"].includes(image.mimeType) ||
        !objectKey.endsWith(image.mimeType === "image/png" ? ".png" : ".jpg")) throw unavailable();
      const settings = await request(`bucket/${bucket}`, "GET");
      if (!settings || typeof settings !== "object" || !("id" in settings) || settings.id !== bucket ||
        !("public" in settings) || settings.public !== false ||
        !("file_size_limit" in settings) || Number(settings.file_size_limit) !== IMAGE_LIMITS.maxBytes ||
        !("allowed_mime_types" in settings) || !Array.isArray(settings.allowed_mime_types) ||
        settings.allowed_mime_types.length !== 2 || !settings.allowed_mime_types.includes("image/png") ||
        !settings.allowed_mime_types.includes("image/jpeg")) throw unavailable();
      const result = await request(`object/${bucket}/${objectKey}`, "POST",
        new Blob([Uint8Array.from(image.bytes)], { type: image.mimeType }), image.mimeType);
      if (!result || typeof result !== "object" || !("Key" in result) || result.Key !== `${bucket}/${objectKey}`) throw unavailable();
    },
    /** Delete one exact DB-authorized pending-attempt key; no listing/prefix/tree deletion. */
    async remove(objectKey: string): Promise<void> {
      if (!keyPattern.test(objectKey)) throw unavailable();
      const result = await request(`object/${bucket}`, "DELETE", JSON.stringify({ prefixes: [objectKey] }));
      if (!Array.isArray(result) || result.length > 1 || result.some(item =>
        !item || typeof item !== "object" || item.name !== objectKey)) throw unavailable();
    },
    /** Generate a short-lived signed URL for reading a private registration document. */
    async createSignedUrl(objectKey: string, expiresInSeconds = 60): Promise<string> {
      if (!keyPattern.test(objectKey) || !Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > 300) {
        throw unavailable();
      }
      const result = await request(`object/sign/${bucket}/${objectKey}`, "POST", JSON.stringify({ expiresIn: expiresInSeconds }));
      if (!result || typeof result !== "object") throw unavailable();
      const rawPath = ("signedURL" in result ? result.signedURL : "signedUrl" in result ? result.signedUrl : null) as string | null;
      if (typeof rawPath !== "string" || !rawPath) throw unavailable();
      if (rawPath.startsWith("http://") || rawPath.startsWith("https://")) {
        return rawPath;
      }
      const prefix = rawPath.startsWith("/storage/v1") ? "" : "/storage/v1";
      const slash = rawPath.startsWith("/") ? "" : "/";
      return `${origin}${prefix}${slash}${rawPath}`;
    },
  });
}
