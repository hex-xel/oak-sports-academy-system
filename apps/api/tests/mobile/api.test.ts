import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));
vi.mock("expo-secure-store", () => ({}));
import { ApiClientError, createApiClient, resolveApiUrl } from "../../../mobile/lib/api.js";

afterEach(() => { vi.useRealTimers(); });
const baseUrl = () => "https://synthetic.example.test/api/v1";
describe("mobile JSON API transport", () => {
  it("allows the bounded own attendance decision feed and rejects identity query injection", async () => {
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response("{}"));
    const client = createApiClient({ baseUrl, fetch: transport, readToken: async () => "synthetic" });
    await client.request("/student/attendance/notifications?limit=20", "GET");
    await client.request("/student/attendance/notifications?limit=20&activity=interactive", "GET");
    await expect(client.request("/student/attendance/notifications?limit=20&studentId=other", "GET"))
      .rejects.toMatchObject({ code: "API_CONFIGURATION" });
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it("downloads only a bounded own evidence image with the bearer in headers", async () => {
    const bytes = new Uint8Array(5120);
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response(bytes, { headers: { "Content-Type": "image/png" } }));
    const client = createApiClient({ baseUrl, fetch: transport, readToken: async () => "synthetic" });
    const id = "00000000-0000-4000-8000-000000000001";
    const image = await client.attendanceEvidence(id);
    expect(image.type).toBe("image/png"); expect(image.size).toBe(5120);
    expect(transport.mock.calls[0]?.[0]).toBe(`${baseUrl()}/student/attendance/evidence/${id}/content`);
    expect(transport.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: "Bearer synthetic" });
    await expect(client.attendanceEvidence("../foreign?token=secret")).rejects.toMatchObject({ code: "API_CONFIGURATION" });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("rejects non-image evidence responses and applies the existing 401 invalidation", async () => {
    const transport = vi.fn<typeof fetch>().mockImplementationOnce(async () => new Response("{}"))
      .mockImplementationOnce(async () => new Response('{"code":"UNAUTHENTICATED"}', { status: 401 }));
    const client = createApiClient({ baseUrl, fetch: transport, readToken: async () => "synthetic" });
    const rejected = vi.fn().mockResolvedValue(undefined); client.setUnauthorizedHandler(() => rejected);
    const id = "00000000-0000-4000-8000-000000000001";
    await expect(client.attendanceEvidence(id)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(client.attendanceEvidence(id)).rejects.toMatchObject({ status: 401 });
    expect(rejected).toHaveBeenCalledTimes(1);
  });
  it("allows only the fixed Home refresh query while rejecting identity or arbitrary query injection", async () => {
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response("{}"));
    const client = createApiClient({ baseUrl, fetch: transport, readToken: async () => "synthetic" });
    await client.request("/student/home", "GET");
    await client.request("/student/home?activity=interactive", "GET");
    expect(transport.mock.calls[1]?.[0]).toBe(`${baseUrl()}/student/home?activity=interactive`);
    for (const path of ["/student/home?userId=other", "/student/home?activity=interactive&userId=other",
      "/student/home?activity=invalid", "/auth/session?activity=interactive"]) {
      await expect(client.request(path, "GET")).rejects.toMatchObject({ code: "API_CONFIGURATION" });
    }
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it("invalidates authenticated 401s once per request without replaying or affecting login failures", async () => {
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response("{}", { status: 401 }));
    const rejected = vi.fn().mockResolvedValue(undefined);
    const capture = vi.fn(() => rejected);
    const client = createApiClient({ baseUrl, fetch: transport, readToken: async () => "saved" });
    client.setUnauthorizedHandler(capture);
    await expect(client.session()).rejects.toMatchObject({ status: 401 });
    expect(rejected).toHaveBeenCalledTimes(1);
    await expect(client.login({ email: "s@example.test", password: "x" })).rejects.toMatchObject({ status: 401 });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it("does not await queued cleanup or invalidate on permission and server failures", async () => {
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response("{}", { status: 401 }));
    const rejected = vi.fn(() => new Promise<void>(() => {}));
    const client = createApiClient({ baseUrl, fetch: transport, readToken: async () => "saved" });
    client.setUnauthorizedHandler(() => rejected);
    await expect(client.session()).rejects.toMatchObject({ status: 401 });
    for (const status of [403, 500]) {
      transport.mockResolvedValueOnce(new Response("{}", { status }));
      await expect(client.session()).rejects.toMatchObject({ status });
    }
    expect(rejected).toHaveBeenCalledTimes(1);
  });
  it("uses an explicit LAN override in development and HTTPS config in release", () => {
    expect(resolveApiUrl("https://api.example.test/api/v1/", "http://192.168.1.5:3000/api/v1", true))
      .toBe("http://192.168.1.5:3000/api/v1");
    expect(resolveApiUrl("https://api.example.test/api/v1", "http://192.168.1.5:3000/api/v1", false))
      .toBe("https://api.example.test/api/v1");
    for (const invalid of [undefined, "$EXPO_PUBLIC_API_URL", "http://api.example.test/api/v1", "https://u:p@api.example.test/api/v1",
      "https://api.example.test/api/v1?token=x", "https://api.example.test/api/v1#x", "https://api.example.test"]) {
      expect(() => resolveApiUrl(invalid, undefined, false)).toThrow(ApiClientError);
    }
  });
  it("projects credential fields, identifies native login and never sends a saved bearer or cookies", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"ok":true}'));
    const readToken = vi.fn().mockResolvedValue("saved-secret");
    const client = createApiClient({ baseUrl, fetch: transport, readToken });
    await client.login({ email: "synthetic@example.test", password: " secret ", role: "ADMIN" } as never);
    expect(readToken).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe(`${baseUrl()}/auth/login`);
    expect(init?.headers).toEqual({ Accept: "application/json", "Content-Type": "application/json", "X-Client-Platform": "mobile" });
    expect(init?.credentials).toBe("omit");
    expect(init?.redirect).toBe("error");
    expect(JSON.parse(String(init?.body))).toEqual({ email: "synthetic@example.test", password: " secret " });
  });
  it("injects bearer only into headers and accepts bodyless logout", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = createApiClient({ baseUrl, fetch: transport, readToken: async () => "synthetic-token" });
    expect(await client.logout()).toBeUndefined();
    expect(transport.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: "Bearer synthetic-token" });
    expect(transport.mock.calls[0]?.[0]).not.toContain("synthetic-token");
    await expect(client.request("//evil.example/steal", "GET")).rejects.toMatchObject({ code: "API_CONFIGURATION" });
    await expect(client.request("/auth/session?token=x", "GET")).rejects.toMatchObject({ code: "API_CONFIGURATION" });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("preserves Retry-After and a known code but discards arbitrary server/native messages", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      '{"code":"RATE_LIMITED","message":"private secret","stack":"private"}', { status: 429, headers: { "Retry-After": "900" } }));
    const client = createApiClient({ baseUrl, fetch: transport, readToken: async () => "synthetic" });
    await expect(client.session()).rejects.toMatchObject({ code: "RATE_LIMITED", status: 429, retryAfter: "900" });
    await expect(client.session()).rejects.not.toHaveProperty("message", "private secret");
    expect(transport).toHaveBeenCalledTimes(2); // Each explicit call makes exactly one attempt.
  });
  it("does not retry network failures or silently delete a token", async () => {
    const transport = vi.fn<typeof fetch>().mockRejectedValue(new Error("private network data"));
    const client = createApiClient({ baseUrl, fetch: transport, readToken: async () => "synthetic" });
    await expect(client.logout()).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("does not treat a non-contract 200 response as confirmed logout", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { status: 200 }));
    const client = createApiClient({ baseUrl, fetch: transport, readToken: async () => "synthetic" });
    await expect(client.logout()).rejects.toMatchObject({ code: "INVALID_RESPONSE", status: 200 });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("bounds a hanging fetch, aborts it and allows a separate explicit retry", async () => {
    vi.useFakeTimers();
    const transport = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}));
    const client = createApiClient({ baseUrl, fetch: transport, timeoutMs: 1_000 });
    const result = expect(client.login({ email: "s@example.test", password: "x" })).rejects.toMatchObject({ code: "TIMEOUT" });
    await vi.advanceTimersByTimeAsync(1_000);
    await result;
    expect((transport.mock.calls[0]?.[1]?.signal as AbortSignal).aborted).toBe(true);
    transport.mockResolvedValue(new Response("{}"));
    await expect(client.login({ email: "s@example.test", password: "x" })).resolves.toEqual({});
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it("bounds response body decoding too", async () => {
    vi.useFakeTimers();
    const transport = vi.fn<typeof fetch>().mockResolvedValue({ ok: true, status: 200,
      json: () => new Promise(() => {}), headers: new Headers() } as Response);
    const client = createApiClient({ baseUrl, fetch: transport, timeoutMs: 1_000 });
    const result = expect(client.login({ email: "s@example.test", password: "x" })).rejects.toMatchObject({ code: "TIMEOUT" });
    await vi.advanceTimersByTimeAsync(1_000);
    await result;
  });
  it("rejects malformed JSON success and fails closed without a stored token", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response("not json"));
    const client = createApiClient({ baseUrl, fetch: transport, readToken: async () => null });
    await expect(client.login({ email: "s@example.test", password: "x" })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(client.session()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
