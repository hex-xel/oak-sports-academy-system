import { describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: {} }));
vi.mock("expo-secure-store", () => ({}));
import { ApiClientError, createApiClient } from "../../../mobile/lib/api.js";
import { fetchPaymentOutcomes, parsePaymentOutcomes } from "../../../mobile/lib/payment-outcomes-api.js";
import { createOutcomeState } from "../../../mobile/features/notifications/outcome-state.js";

const alice = "00000000-0000-4000-8000-000000000001";
const bob = "00000000-0000-4000-8000-000000000002";
const outcome = "00000000-0000-4000-8000-000000000003";
const payment = "00000000-0000-4000-8000-000000000004";
const item = { id: outcome, paymentId: payment, status: "Confirmed", createdAt: "2026-11-09T09:00:00.000Z" };
const page = { studentId: alice, items: [item], nextCursor: null };

describe("Student own outcome adapter and account-isolated recovery", () => {
  it("allows bounded Notifications queries through the real client path guard and keeps arbitrary queries blocked", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify(page), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    const client = createApiClient({ baseUrl: () => "https://academy.example/api/v1", readToken: async () => "synthetic-token", fetch: fetcher });
    expect(await fetchPaymentOutcomes(alice, null, false, client.request)).toEqual(page);
    await fetchPaymentOutcomes(alice, outcome, true, client.request);
    expect(fetcher.mock.calls.map(call => String(call[0]))).toEqual([
      "https://academy.example/api/v1/student/notifications?limit=20",
      `https://academy.example/api/v1/student/notifications?limit=20&cursor=${outcome}&activity=interactive`,
    ]);
    for (const path of ["/student/notifications?limit=51", `/student/notifications?limit=20&userId=${bob}`,
      "/student/notifications?limit=20&cursor=bad", "/student/notifications?limit=20&activity=anything"]) {
      await expect(client.request(path, "GET")).rejects.toMatchObject({ code: "API_CONFIGURATION" });
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("projects own terminal outcomes only, discarding extra fields and rejecting foreign/malformed rows", () => {
    expect(parsePaymentOutcomes({ ...page, recipient: "private", items: [{ ...item, leaseId: "private" }] }, alice)).toEqual(page);
    for (const value of [{ ...page, studentId: bob }, { ...page, items: [{ ...item, status: "Pending" }] },
      { ...page, items: [item, item] }, { ...page, nextCursor: payment }, { ...page, items: [{ ...item, createdAt: "invalid" }] }]) {
      expect(() => parsePaymentOutcomes(value, alice)).toThrow(ApiClientError);
    }
  });
  it("classifies initial load as background and explicit refresh as interactive without auto retries", async () => {
    const request = vi.fn().mockResolvedValue(page);
    expect(await fetchPaymentOutcomes(alice, null, false, request)).toEqual(page);
    await fetchPaymentOutcomes(alice, outcome, true, request);
    expect(request.mock.calls).toEqual([["/student/notifications?limit=20", "GET"],
      [`/student/notifications?limit=20&cursor=${outcome}&activity=interactive`, "GET"]]);
    request.mockRejectedValue(new ApiClientError("NETWORK_ERROR"));
    await expect(fetchPaymentOutcomes(alice, null, false, request)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(3);
  });
  it("coalesces loads and suppresses late replies after account switch/sign-out", async () => {
    let resolve!: (value: unknown) => void;
    const late = new Promise<unknown>(done => { resolve = done; });
    const loader = vi.fn().mockReturnValueOnce(late).mockResolvedValue({ studentId: bob, items: [], nextCursor: null });
    const state = createOutcomeState(loader); state.setAccount(alice);
    const first = state.load(); expect(state.load()).toBe(first);
    await Promise.resolve(); // Let the first request start before switching accounts.
    state.setAccount(bob); await state.load(); resolve(page); await first;
    expect(state.getSnapshot().page?.studentId).toBe(bob);
    state.setAccount(null); expect(state.getSnapshot().page).toBeNull();
    await state.load(); expect(loader).toHaveBeenCalledTimes(2);
  });
  it("preserves safe stale content on timeout but clears protected content on permission/session failure", async () => {
    const loader = vi.fn().mockResolvedValueOnce(page).mockRejectedValueOnce(new ApiClientError("TIMEOUT"))
      .mockRejectedValueOnce(new ApiClientError("FORBIDDEN", 403));
    const state = createOutcomeState(loader); state.setAccount(alice); await state.load();
    await state.load(true); expect(state.getSnapshot().page).toEqual(page); expect(state.getSnapshot().error).toContain("timed out");
    await state.load(true); expect(state.getSnapshot().page).toBeNull(); expect(state.getSnapshot().error).toContain("unavailable");
  });
  it("unblocks explicit retry after a synchronous loader failure", async () => {
    const loader = vi.fn().mockImplementationOnce(() => { throw new ApiClientError("NETWORK_ERROR"); }).mockResolvedValue(page);
    const state = createOutcomeState(loader); state.setAccount(alice);
    await state.load(); expect(state.getSnapshot().busy).toBe(false); expect(state.getSnapshot().error).toContain("connection");
    await state.load(true); expect(state.getSnapshot().page).toEqual(page); expect(state.getSnapshot().error).toBeNull();
    expect(loader).toHaveBeenCalledTimes(2);
  });
  it("retries each failed server request and distinguishes an unavailable endpoint from connection failure", async () => {
    const loader = vi.fn().mockRejectedValueOnce(new ApiClientError("INTERNAL_ERROR", 404))
      .mockRejectedValueOnce(new ApiClientError("INTERNAL_ERROR", 500)).mockResolvedValue(page);
    const state = createOutcomeState(loader); state.setAccount(alice);
    await state.load(); expect(state.getSnapshot().error).toContain("temporarily unavailable");
    await state.load(true); expect(state.getSnapshot().error).toContain("academy server");
    await state.load(true); expect(state.getSnapshot().page).toEqual(page); expect(state.getSnapshot().error).toBeNull();
    expect(loader.mock.calls).toEqual([[alice, null, false], [alice, null, true], [alice, null, true]]);
  });
  it("honors Retry-After without automatic requests and clears cooldown after successful explicit retry", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const loader = vi.fn().mockRejectedValueOnce(new ApiClientError("RATE_LIMITED", 429, "2")).mockResolvedValue(page);
      const state = createOutcomeState(loader); state.setAccount(alice); await state.load();
      expect(state.getSnapshot().retryAt).toBe(1_002_000);
      await state.load(true); expect(loader).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(1_002_000); await state.load(true);
      expect(loader).toHaveBeenCalledTimes(2); expect(state.getSnapshot().page).toEqual(page);
      expect(state.getSnapshot().retryAt).toBe(0); expect(state.getSnapshot().error).toBeNull();
      state.setAccount(null); expect(state.getSnapshot().page).toBeNull(); expect(state.getSnapshot().retryAt).toBe(0);
    } finally { clock.mockRestore(); }
  });
  it("refuses a stalled older-page cursor while retaining the last valid account page", async () => {
    const loader = vi.fn().mockResolvedValue({ ...page, nextCursor: outcome });
    const state = createOutcomeState(loader); state.setAccount(alice); await state.load(); await state.load(true, true);
    expect(state.getSnapshot().page).toEqual({ ...page, nextCursor: outcome });
    expect(state.getSnapshot().busy).toBe(false); expect(state.getSnapshot().error).toContain("could not be read");
    expect(loader).toHaveBeenCalledTimes(2);
  });
});
