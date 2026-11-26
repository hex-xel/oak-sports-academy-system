import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: {} })); vi.mock("expo-secure-store", () => ({}));
import { ApiClientError, createApiClient } from "../../../mobile/lib/api.js";
import { evaluationRange, parseEvaluationPage, type EvaluationPage } from "../../../mobile/lib/module-3-schedule-api.js";
import { createEvaluationState } from "../../../mobile/features/schedule/module-3-schedule-state.js";
const alice = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; const bob = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const source = (id = alice) => ({ id, version: 1, status: "PUBLISHED", membership: "ACTIVE", roster: null,
  startsAt: "2026-11-12T01:00:00.000Z", endsAt: "2026-11-12T02:30:00.000Z", coachName: "Synthetic Coach", areaName: "Synthetic Area", cancellationReason: null });
const page = (items: unknown[] = [], nextCursor: string | null = null) => parseEvaluationPage({ studentId: alice, items, nextCursor }, alice, "2026-11");
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
describe("own Module 3 calendar boundary", () => {
  it("covers the exact 42 Manila days with an exclusive UTC end and no peer data", () => {
    expect(evaluationRange("2026-11")).toEqual({ from: "2026-10-25T16:00:00.000Z", to: "2026-12-06T16:00:00.000Z" });
    const parsed = page([{ ...source(), studentId: bob, applicationId: bob, privateDocument: "private" }]);
    expect(parsed.items).toHaveLength(1); expect(parsed.items[0]).not.toHaveProperty("studentId"); expect(JSON.stringify(parsed)).not.toContain("private");
    expect(page([{ ...source(), status: "CANCELLED", cancellationReason: "Area unavailable" }]).items[0]?.status).toBe("CANCELLED");
    expect(page([{ ...source(), membership: "RELEASED" }]).items[0]?.membership).toBe("RELEASED");
  });
  it("rejects foreign owners, drafts, rosters, invalid ranges, duplicate IDs and inconsistent cursors", () => {
    expect(() => parseEvaluationPage({ studentId: bob, items: [], nextCursor: null }, alice, "2026-11")).toThrow();
    for (const patch of [{ status: "DRAFT" }, { roster: [bob] }, { endsAt: "2026-11-12T01:00:00.000Z" },
      { startsAt: "2026-12-06T16:00:00.000Z", endsAt: "2026-12-06T17:00:00.000Z" }, { version: 0 }, { membership: "UNKNOWN" }]) {
      expect(() => page([{ ...source(), ...patch }])).toThrow();
    }
    expect(() => page([source(), source()])).toThrow(); expect(() => page([source(bob), source()])).toThrow(); expect(() => page([source()], bob)).toThrow();
  });
  it("discards late replies after account or calendar changes", async () => {
    const old = deferred<EvaluationPage>(); const load = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce({ studentId: bob, items: [], nextCursor: null });
    const state = createEvaluationState(load); state.scope(alice, "2026-11"); const pending = state.refresh(false); await Promise.resolve();
    state.scope(bob, "2026-12"); await state.refresh(false); old.resolve(page([source()])); await pending;
    expect(state.getSnapshot().page?.studentId).toBe(bob); expect(state.getSnapshot().page?.items).toEqual([]);
    state.scope(null, ""); expect(state.getSnapshot()).toMatchObject({ page: null, busy: false, error: null });
  });
  it("coalesces reads, advances keysets and preserves safe data when paging fails", async () => {
    const next = deferred<EvaluationPage>(); const load = vi.fn().mockResolvedValueOnce(page([source()], alice)).mockReturnValueOnce(next.promise)
      .mockResolvedValueOnce(page([source()], alice)).mockResolvedValueOnce(page([source()], alice));
    const state = createEvaluationState(load); state.scope(alice, "2026-11"); await state.refresh(false);
    const pending = state.more(); expect(state.more()).toBe(pending); await Promise.resolve(); next.resolve(page([source(bob)])); await pending;
    expect(state.getSnapshot().page?.items).toHaveLength(2);
    await state.refresh(); await state.more(); expect(state.getSnapshot().error).toBeTruthy(); expect(state.getSnapshot().page?.items).toHaveLength(1);
  });
  it("respects Retry-After and clears private data on denied reads", async () => {
    vi.useFakeTimers(); const load = vi.fn().mockResolvedValueOnce(page([source()])).mockRejectedValueOnce(new ApiClientError("RATE_LIMITED", 429, "12"))
      .mockRejectedValueOnce(new ApiClientError("FORBIDDEN", 403));
    const state = createEvaluationState(load); state.scope(alice, "2026-11"); await state.refresh(); await state.refresh();
    await state.refresh(); expect(load).toHaveBeenCalledTimes(2); expect(state.getSnapshot().page?.items).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(12_001); await state.refresh(); expect(state.getSnapshot()).toMatchObject({ page: null, busy: false });
  });
  it("allows only the reviewed own query before authenticated transport", async () => {
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response("{}", { status: 200 }));
    const client = createApiClient({ baseUrl: () => "https://synthetic.example.test/api/v1", fetch: transport, readToken: async () => "synthetic" });
    const range = evaluationRange("2026-11"); const path = `/student/module-3/schedule?from=${range.from}&to=${range.to}&limit=20`;
    await client.request(`${path}&cursor=${alice}&activity=interactive`, "GET");
    for (const forbidden of [`${path}&studentId=${bob}`, `${path}&limit=10`, `${path}#foreign`]) await expect(client.request(forbidden, "GET")).rejects.toMatchObject({ code: "API_CONFIGURATION" });
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
