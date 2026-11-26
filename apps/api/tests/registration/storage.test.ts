import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPrivateRegistrationStorage } from "../../src/modules/documents/storage.js";
import { parseRegistrationStorageEnv } from "../../src/config/registration-storage-env.js";
import type { ValidatedImage } from "../../src/modules/documents/image-validation.js";

const url = "https://exampleprojectref0000.supabase.co";
const secretKey = "sb_secret_synthetic_test_only_not_a_real_key";
const key = `${randomUUID()}/${randomUUID()}.png`;
const image: ValidatedImage = { bytes: Buffer.alloc(5120), byteSize: 5120, width: 400, height: 400,
  mimeType: "image/png", checksum: "a".repeat(64), objectName: "ignored.png" };
const settings = { id: "registration-documents", public: false, file_size_limit: 5242880,
  allowed_mime_types: ["image/jpeg", "image/png"] };
const response = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
afterEach(() => vi.useRealTimers());

describe("bounded private Storage REST adapter", () => {
  it("downloads only an exact private absence key with bounded content and no bearer URL", async () => {
    const absence = `absence/${key}`;
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(Uint8Array.from(Buffer.alloc(5120)), { headers: { "content-type": "image/png" } }));
    const storage = createPrivateRegistrationStorage({ url, secretKey, fetch: fetcher });
    expect(await storage.download!(absence)).toEqual({ bytes: Buffer.alloc(5120), mimeType: "image/png" });
    expect(fetcher.mock.calls[0]).toEqual([`${url}/storage/v1/object/authenticated/registration-documents/${absence}`,
      expect.objectContaining({ method: "GET", redirect: "error", credentials: "omit", headers: { apikey: secretKey } })]);
    await expect(storage.download!(`absence/../${key}`)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("bounds binary downloads and rejects unexpected MIME without provider diagnostics", async () => {
    for (const [body, mime] of [[Buffer.alloc(5242881), "image/png"], [Buffer.alloc(100), "image/png"], [Buffer.alloc(5120), "text/html"]] as const) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(Uint8Array.from(body), { headers: { "content-type": mime } }));
      await expect(createPrivateRegistrationStorage({ url, secretKey, fetch: fetcher }).download!(key)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });
  it("uses secret apikey only, checks privacy, disables upsert and deletes one exact key", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response(settings))
      .mockResolvedValueOnce(response({ Key: `registration-documents/${key}` })).mockResolvedValueOnce(response([{ name: key }]));
    const storage = createPrivateRegistrationStorage({ url, secretKey, fetch: fetcher });
    await storage.upload(key, image); await storage.remove(key);
    expect(fetcher.mock.calls.map(call => call[0])).toEqual([
      `${url}/storage/v1/bucket/registration-documents`, `${url}/storage/v1/object/registration-documents/${key}`,
      `${url}/storage/v1/object/registration-documents`,
    ]);
    const upload = fetcher.mock.calls[1]![1]!;
    expect(upload.headers).toEqual({ apikey: secretKey, "Content-Type": "image/png", "x-upsert": "false" });
    expect(upload.redirect).toBe("error"); expect(upload.credentials).toBe("omit");
    expect(fetcher.mock.calls[2]![1]!.body).toBe(JSON.stringify({ prefixes: [key] }));
  });

  it("fails closed for public/misconfigured buckets and unsafe targets before uploading", async () => {
    for (const bad of [{ ...settings, public: true }, { ...settings, file_size_limit: null },
      { ...settings, allowed_mime_types: ["image/svg+xml"] }]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response(bad));
      await expect(createPrivateRegistrationStorage({ url, secretKey, fetch: fetcher }).upload(key, image))
        .rejects.toMatchObject({ code: "INTERNAL_ERROR" });
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
    for (const invalid of ["../another.png", `https://example.test/${key}`, `${key}?token=anything`]) {
      const fetcher = vi.fn<typeof fetch>();
      await expect(createPrivateRegistrationStorage({ url, secretKey, fetch: fetcher }).remove(invalid)).rejects.toThrow();
      expect(fetcher).not.toHaveBeenCalled();
    }
    expect(() => createPrivateRegistrationStorage({ url: "https://example.test", secretKey })).toThrow("configuration");
    expect(() => parseRegistrationStorageEnv({ SUPABASE_URL: url, SUPABASE_STORAGE_SECRET_KEY: "publishable-private-input" }))
      .toThrow("SUPABASE_URL or SUPABASE_STORAGE_SECRET_KEY");
  });

  it("bounds response bytes/deadlines and hides provider errors without automatic retries", async () => {
    const oversized = vi.fn<typeof fetch>().mockResolvedValue(response({ text: "x".repeat(17000) }));
    await expect(createPrivateRegistrationStorage({ url, secretKey, fetch: oversized }).remove(key))
      .rejects.toMatchObject({ code: "INTERNAL_ERROR", message: "Something went wrong. Please try again." });
    expect(oversized).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    const stalled = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}));
    const pending = createPrivateRegistrationStorage({ url, secretKey, fetch: stalled, timeoutMs: 20 }).remove(key);
    const failure = expect(pending).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    await vi.advanceTimersByTimeAsync(21); await failure;
    expect(stalled).toHaveBeenCalledTimes(1);
    expect(stalled.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  });
});
