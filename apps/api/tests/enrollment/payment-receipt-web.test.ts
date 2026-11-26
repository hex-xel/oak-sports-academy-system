import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server.js";
import { proxyPayment } from "../../../web/src/lib/payment-proxy.js";
import { apiDecidePayment, callApi } from "../../../web/src/lib/api.js";
const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; const token = "a".repeat(64);
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
describe("fixed private receipt Admin BFF", () => {
  it("uses a longer bounded deadline only for decisions that include post-commit delivery", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response("{}", { headers: { "Content-Type": "application/json" } })); vi.stubGlobal("fetch", fetcher);
    await apiDecidePayment(token, id, { operationId: id, expectedVersion: 1, decision: "CONFIRM", confirmed: true });
    expect(deadline).toHaveBeenLastCalledWith(25_000);
    await callApi("/api/v1/admin/payments", { method: "GET" }); expect(deadline).toHaveBeenLastCalledWith(10_000);
    await expect(callApi("/api/v1/admin/payments", { method: "GET" }, 31_000)).rejects.toThrow("Invalid API deadline");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("forwards only the fixed payment target using the private cookie and no-store", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(new Uint8Array(5120), { headers: { "Content-Type": "image/png" } })); vi.stubGlobal("fetch", fetcher);
    const response = await proxyPayment(new NextRequest(`http://localhost:3000/api/admin/payments/${id}/receipt`, { headers: { cookie: `oak_admin_session=${token}` } }), "receipt", id);
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
    expect(fetcher.mock.calls[0]?.[0]).toBe(`http://127.0.0.1:4000/api/v1/admin/payments/${id}/receipt/content`);
    expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
    expect(response.headers.get("content-type")).toBe("image/png");
    expect((await response.arrayBuffer()).byteLength).toBe(5120);
  });
  it("blocks missing cookies, foreign query fields and malformed targets before fetch", async () => {
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    const url = `http://localhost:3000/api/admin/payments/${id}/receipt`;
    expect((await proxyPayment(new NextRequest(url), "receipt", id)).status).toBe(401);
    const headers = { cookie: `oak_admin_session=${token}` };
    expect((await proxyPayment(new NextRequest(`${url}?url=https://foreign.example`, { headers }), "receipt", id)).status).toBe(400);
    expect((await proxyPayment(new NextRequest(url, { headers }), "receipt", "../foreign")).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
