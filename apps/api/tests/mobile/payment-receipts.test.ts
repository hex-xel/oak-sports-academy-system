import { describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: {} })); vi.mock("expo-secure-store", () => ({}));
import { createApiClient } from "../../../mobile/lib/api.js";
import { privateReceiptUrl } from "../../../mobile/lib/payment-receipts.js";

const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
describe("private receipt native transport and URL validation", () => {
  it("sends raw authenticated bytes only to the fixed receipt endpoint without automatic retry", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ receiptId: id, state: "Ready" }), { headers: { "Content-Type": "application/json" } }));
    const client = createApiClient({ baseUrl: () => "http://localhost:4000/api/v1", readToken: async () => "a".repeat(64), fetch: fetcher });
    const blob = new Blob([new Uint8Array(5120)]); const binary = { blob, mimeType: "image/png" as const, extension: "png" as const, operationId: id, checkoutId: id };
    await client.request("/student/payment-receipts", "PUT", undefined, true, binary);
    expect(fetcher).toHaveBeenCalledTimes(1); expect(fetcher.mock.calls[0]?.[1]?.body).toBe(blob);
    expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({ "Content-Type": "image/png", "X-Receipt-Operation-Id": id, Authorization: `Bearer ${"a".repeat(64)}` });
    await expect(client.request("/student/payments", "PUT", undefined, true, binary)).rejects.toMatchObject({ code: "API_CONFIGURATION" });
    await expect(client.request("/student/payment-receipts", "PUT", undefined, true, { ...binary, extension: "jpg" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("accepts only fresh private HTTPS views and explicitly recognizes historical missing images", () => {
    const value = { available: true, url: "https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/sign/registration-documents/image.png?token=synthetic", expiresAt: new Date(Date.now() + 60_000).toISOString() };
    expect(privateReceiptUrl(value)?.url).toBe(value.url); expect(privateReceiptUrl({ available: false })).toBeNull();
    for (const patch of [{ url: "https://foreign.example/receipt.png" }, { url: "not-a-url" }, { url: value.url.replace("https:", "http:") },
      { expiresAt: new Date(Date.now() - 1).toISOString() }, { expiresAt: new Date(Date.now() + 120_000).toISOString() }, { available: "true" }]) {
      expect(() => privateReceiptUrl({ ...value, ...patch })).toThrow();
    }
  });
});
