import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server.js";
import { proxyAttendance } from "../../../web/src/lib/attendance-proxy.js";

const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const session = "c".repeat(64);
function incoming(path: string, method = "GET", body?: string, origin: string | null = "http://localhost:3000") {
  return new NextRequest(`http://localhost:3000/api/admin/attendance/${path}`, { method,
    headers: { cookie: `oak_admin_session=${session}`, "Content-Type": "application/json", ...(origin ? { origin } : {}) },
    ...(body === undefined ? {} : { body }) });
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("fixed attendance browser bridge", () => {
  it("forwards exactly one mark request using only the server cookie token", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const receipt = { operationId: id, changes: [] };
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify(receipt), { status: 200 })); vi.stubGlobal("fetch", fetcher);
    const body = JSON.stringify({ operationId: id, expectedSessionVersion: 1, confirmed: true, changes: [] });
    const response = await proxyAttendance(incoming(`sessions/${id}/marks`, "POST", body), ["sessions", id, "marks"]);
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(receipt); expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe(`http://127.0.0.1:4000/api/v1/admin/attendance/sessions/${id}/marks`);
    expect(fetcher.mock.calls[0]?.[1].headers).toEqual({ Authorization: `Bearer ${session}`, "Content-Type": "application/json" });
    expect(fetcher.mock.calls[0]?.[1].body).toBe(body); expect(response.headers.get("authorization")).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("blocks cross-origin/missing-origin writes, wrong methods/targets and duplicate or foreign query keys", async () => {
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    expect((await proxyAttendance(incoming(`sessions/${id}/marks`, "POST", "{}", "https://other.test"), ["sessions", id, "marks"])).status).toBe(403);
    expect((await proxyAttendance(incoming(`sessions/${id}/marks`, "POST", "{}", null), ["sessions", id, "marks"])).status).toBe(403);
    for (const [method, path, parts] of [
      ["DELETE", `sessions/${id}`, ["sessions", id]], ["PATCH", `sessions/${id}/marks`, ["sessions", id, "marks"]],
      ["POST", "operations", ["operations"]], ["GET", "reasons?studentId=other", ["reasons"]],
      ["GET", "sessions/%2e%2e", ["sessions", "../users"]], ["GET", "sessions?date=a&date=b", ["sessions"]],
      ["GET", `operations/${id}?activity=interactive`, ["operations", id]], ["GET", "sessions?userId=other", ["sessions"]],
      ["POST", `sessions/${id}/marks?activity=interactive`, ["sessions", id, "marks"]],
    ] as const) {
      expect((await proxyAttendance(incoming(path, method, method === "POST" || method === "PATCH" ? "{}" : undefined), parts)).status).toBe(400);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("requires authentication and accepts a matching Referer only when Origin is absent", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response("{}", { status: 200 })); vi.stubGlobal("fetch", fetcher);
    const missing = new NextRequest("http://localhost:3000/api/admin/attendance/sessions");
    expect((await proxyAttendance(missing, ["sessions"])).status).toBe(401); expect(fetcher).not.toHaveBeenCalled();
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const request = new NextRequest(`http://localhost:3000/api/admin/attendance/sessions/${id}/marks`, { method: "POST",
      headers: { cookie: `oak_admin_session=${session}`, "Content-Type": "application/json", referer: "http://localhost:3000/attendance" }, body: "{}" });
    expect((await proxyAttendance(request, ["sessions", id, "marks"])).status).toBe(200);
  });

  it("bounds actual UTF-8 bytes and rejects invalid JSON, media type and declared size before forwarding", async () => {
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    const path = `sessions/${id}/marks`; const parts = ["sessions", id, "marks"];
    const oversized = JSON.stringify({ reason: "界".repeat(3000) });
    expect(oversized.length).toBeLessThan(8192);
    expect((await proxyAttendance(incoming(path, "POST", oversized), parts)).status).toBe(413);
    for (const body of ["[]", "null", "invalid", ""]) expect((await proxyAttendance(incoming(path, "POST", body), parts)).status).toBe(400);
    const declared = new NextRequest(`http://localhost:3000/api/admin/attendance/${path}`, { method: "POST", headers: {
      cookie: `oak_admin_session=${session}`, origin: "http://localhost:3000", "Content-Type": "application/json", "Content-Length": "9000" }, body: "{}" });
    expect((await proxyAttendance(declared, parts)).status).toBe(413);
    const media = new NextRequest(`http://localhost:3000/api/admin/attendance/${path}`, { method: "POST", headers: {
      cookie: `oak_admin_session=${session}`, origin: "http://localhost:3000", "Content-Type": "text/plain" }, body: "{}" });
    expect((await proxyAttendance(media, parts)).status).toBe(400); expect(fetcher).not.toHaveBeenCalled();
  });

  it("preserves Retry-After and reports an unknown save without retrying or exposing diagnostics", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ code: "RATE_LIMITED", message: "Wait." }), { status: 429, headers: { "Retry-After": "12" } }))
      .mockRejectedValueOnce(new Error("synthetic-private-diagnostic")); vi.stubGlobal("fetch", fetcher);
    const limited = await proxyAttendance(incoming(`sessions/${id}/marks`, "POST", "{}"), ["sessions", id, "marks"]);
    expect(limited.status).toBe(429); expect(limited.headers.get("retry-after")).toBe("12"); expect(fetcher).toHaveBeenCalledTimes(1);
    const failed = await proxyAttendance(incoming(`sessions/${id}/marks`, "POST", "{}"), ["sessions", id, "marks"]);
    expect(failed.status).toBe(502); const result = await failed.json(); expect(result.message).toContain("original operation");
    expect(JSON.stringify(result)).not.toContain("synthetic-private-diagnostic"); expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("keeps receipt recovery a single no-store GET with no mutation replay", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000"); const fetcher = vi.fn().mockResolvedValue(new Response("null", { status: 200 })); vi.stubGlobal("fetch", fetcher);
    const response = await proxyAttendance(incoming(`operations/${id}`), ["operations", id]);
    expect(await response.json()).toBeNull(); expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe(`http://127.0.0.1:4000/api/v1/admin/attendance/operations/${id}`);
    expect(fetcher.mock.calls[0]?.[1].method).toBe("GET"); expect(fetcher.mock.calls[0]?.[1].body).toBeUndefined();
  });

  it("forwards only bounded read-query names to fixed day/detail paths", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const fetcher = vi.fn().mockImplementation(async () => new Response("{}", { status: 200 })); vi.stubGlobal("fetch", fetcher);
    const list = await proxyAttendance(incoming("sessions?date=2026-11-13&limit=20&activity=background"), ["sessions"]);
    expect(list.status).toBe(200);
    expect(fetcher.mock.calls[0]?.[0]).toBe("http://127.0.0.1:4000/api/v1/admin/attendance/sessions?date=2026-11-13&limit=20&activity=background");
    const detail = await proxyAttendance(incoming(`sessions/${id}?activity=interactive`), ["sessions", id]);
    expect(detail.status).toBe(200); expect(detail.headers.get("cache-control")).toBe("no-store");
    expect(fetcher.mock.calls[1]?.[0]).toBe(`http://127.0.0.1:4000/api/v1/admin/attendance/sessions/${id}?activity=interactive`);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("forwards exact medical decision/recovery paths without leaking credentials", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const fetcher = vi.fn().mockImplementation(async () => new Response("{}", { status: 200 })); vi.stubGlobal("fetch", fetcher);
    expect((await proxyAttendance(incoming(`reasons/${id}/decision`, "POST", "{}"), ["reasons", id, "decision"])).status).toBe(200);
    expect(fetcher.mock.calls[0]?.[0]).toBe(`http://127.0.0.1:4000/api/v1/admin/attendance/reasons/${id}/decision`);
    expect((await proxyAttendance(incoming(`reason-operations/${id}`), ["reason-operations", id])).status).toBe(200);
    expect(fetcher.mock.calls[1]?.[1].method).toBe("GET"); expect(fetcher.mock.calls[1]?.[1].body).toBeUndefined();
    expect((await proxyAttendance(incoming(`reasons/${id}/decision`, "POST", "{}", "https://other.test"), ["reasons", id, "decision"])).status).toBe(403);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("proxies bounded no-store image bytes only from the authorized fixed content path", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000"); const bytes = new Uint8Array(5120);
    const fetcher = vi.fn().mockResolvedValue(new Response(bytes, { headers: { "Content-Type": "image/png", "X-Provider-Private": "hidden" } })); vi.stubGlobal("fetch", fetcher);
    const response = await proxyAttendance(incoming(`evidence/${id}/content`), ["evidence", id, "content"]);
    expect(response.status).toBe(200); expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("no-store"); expect(response.headers.get("x-provider-private")).toBeNull();
    expect(response.headers.get("authorization")).toBeNull(); expect((await response.arrayBuffer()).byteLength).toBe(5120);
    expect(fetcher.mock.calls[0]?.[0]).toBe(`http://127.0.0.1:4000/api/v1/admin/attendance/evidence/${id}/content`);
    expect(fetcher.mock.calls[0]?.[1].headers).toEqual({ Authorization: `Bearer ${session}` });
    expect((await proxyAttendance(incoming(`evidence/${id}/content?url=https://other.test`), ["evidence", id, "content"])).status).toBe(400);
  });
  it("rejects invalid binary responses and preserves evidence cooldown without diagnostics", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const fetcher = vi.fn().mockResolvedValueOnce(new Response("provider diagnostic", { headers: { "Content-Type": "text/html" } }))
      .mockResolvedValueOnce(new Response("private diagnostic", { status: 429, headers: { "Retry-After": "12" } })); vi.stubGlobal("fetch", fetcher);
    const bad = await proxyAttendance(incoming(`evidence/${id}/content`), ["evidence", id, "content"]); expect(bad.status).toBe(502); expect(await bad.text()).not.toContain("provider diagnostic");
    const limited = await proxyAttendance(incoming(`evidence/${id}/content`), ["evidence", id, "content"]); expect(limited.status).toBe(429); expect(limited.headers.get("retry-after")).toBe("12");
    expect(await limited.text()).not.toContain("private diagnostic");
  });
});
