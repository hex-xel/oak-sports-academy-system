import { describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: {} })); vi.mock("expo-secure-store", () => ({}));
import type { OwnAttendancePage, OwnAttendanceSummary, OwnAttendanceSession } from "@oak/shared";
import { ApiClientError, createApiClient } from "../../../mobile/lib/api.js";
import { attendanceMonth, attendanceToday, parseAttendancePage, parseAttendanceSummary } from "../../../mobile/lib/attendance-api.js";
import { createAttendanceState } from "../../../mobile/features/attendance/attendance-state.js";

const alice = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", bob = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const now = () => Date.parse("2026-11-13T01:00:00.000Z");
const summary = (studentId = alice, month = "2026-11"): OwnAttendanceSummary => ({ studentId, ...attendanceMonth(month), timezone: "Asia/Manila", retrievedAt: new Date(now()).toISOString(),
  availability: "records", present: 1, absent: 0, unmarked: 1, markedCount: 1, attendanceRate: 100,
  balance: { totalSessions: 10, usedSessions: 1, remainingSessions: 9, unconsumedReservations: 1 }, availableMedicalCredits: 0 });
const row = (assignmentId = alice, startsAt = "2026-11-12T01:00:00.000Z"): OwnAttendanceSession => ({ assignmentId, sessionId: assignmentId, startsAt,
  endsAt: new Date(Date.parse(startsAt) + 3_600_000).toISOString(), timezone: "Asia/Manila", trainingKind: "module-1-group", program: null,
  coachName: "Synthetic Coach", areaName: "Synthetic Area", attendanceId: assignmentId, attendanceVersion: 1, mark: "Present", request: null, medicalCreditState: null });
const page = (studentId = alice, month = "2026-11"): OwnAttendancePage => ({ studentId, ...attendanceMonth(month), timezone: "Asia/Manila", retrievedAt: new Date(now()).toISOString(), filter: "all", items: [row()], nextCursor: null });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

describe("own Student Attendance mobile contract and state", () => {
  it("preserves Module 2 history and rejects a forged module program",()=>{
    const module2={...row(),trainingKind:"module-2-group"};
    expect(parseAttendancePage({...page(),items:[module2]},alice,"2026-11","all").items[0]).toEqual(module2);
    expect(()=>parseAttendancePage({...page(),items:[{...module2,program:"mixed"}]},alice,"2026-11","all")).toThrow();
  });
  it("preserves private history identity and rejects a missing Experienced program",()=>{
    const elite={...row(),trainingKind:"experienced-elite",program:"mixed"};
    expect(parseAttendancePage({...page(),items:[elite]},alice,"2026-11","all").items[0]).toEqual(elite);
    expect(()=>parseAttendancePage({...page(),items:[{...elite,program:null}]},alice,"2026-11","all")).toThrow();
  });
  it("uses actual calendar months, leap days and Manila midnight", () => {
    expect(attendanceMonth("2028-02")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(attendanceMonth("2026-12").to).toBe("2026-12-31");
    expect(attendanceToday(Date.parse("2026-11-30T16:00:00Z"))).toBe("2026-12");
    for (const month of ["1899-12", "9999-01", "2026-13", "2026-1"]) expect(() => attendanceMonth(month)).toThrow();
  });
  it("keeps marked-only null/zero/rounded rates distinct and current package counts independent", () => {
    const s = summary(); expect(parseAttendanceSummary({ ...s, privateEmail: "ignored" }, alice, "2026-11")).toEqual(s);
    expect(parseAttendanceSummary({ ...s, present: 0, absent: 0, markedCount: 0, attendanceRate: null }, alice, "2026-11").attendanceRate).toBeNull();
    expect(parseAttendanceSummary({ ...s, present: 0, absent: 1, attendanceRate: 0 }, alice, "2026-11").attendanceRate).toBe(0);
    expect(parseAttendanceSummary({ ...s, present: 2, absent: 1, markedCount: 3, attendanceRate: 66.67 }, alice, "2026-11").attendanceRate).toBe(66.67);
    for (const patch of [{ studentId: bob }, { markedCount: 3 }, { attendanceRate: 90 }, { balance: { ...s.balance, remainingSessions: 10 } }, { availability: "not-enrolled" }]) {
      expect(() => parseAttendanceSummary({ ...s, ...patch }, alice, "2026-11")).toThrow();
    }
  });
  it("curates safe history and rejects foreign, future, malformed, duplicate and misfiltered rows", () => {
    expect(parseAttendancePage({ ...page(), items: [{ ...row(), medicalCreditState: "Redeemed" }] }, alice, "2026-11", "all").items[0]?.medicalCreditState).toBe("Redeemed");
    expect(parseAttendancePage({ ...page(), privateStorage: "ignored", items: [{ ...row(), explanation: "ignored" }] }, alice, "2026-11", "all")).toEqual(page());
    for (const patch of [{ studentId: bob }, { to: "2026-12-01" }, { items: [row(alice, "2026-11-14T01:00:00.000Z")] }, { items: [row(), row()] },
      { items: [{ ...row(), mark: "Present", request: { id: bob, version: 1, state: "Pending" } }] }, { items: [{ ...row(), attendanceId: null }] }, { nextCursor: "bad+cursor" }]) {
      expect(() => parseAttendancePage({ ...page(), ...patch }, alice, "2026-11", "all")).toThrow();
    }
    expect(() => parseAttendancePage({ ...page(), filter: "absent" }, alice, "2026-11", "absent")).toThrow();
  });
  it("permits only fixed own attendance query shapes through authenticated transport", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({}), { status: 200 }));
    const client = createApiClient({ baseUrl: () => "https://example.test/api/v1", readToken: async () => "synthetic-token", fetch: fetcher });
    await client.request("/student/attendance?from=2026-11-01&to=2026-11-30&filter=all&limit=50&cursor=opaque_cursor&activity=interactive", "GET");
    await client.request("/student/attendance/summary?from=2026-11-01&to=2026-11-30", "GET");
    await expect(client.request(`/student/attendance?from=2026-11-01&to=2026-11-30&studentId=${bob}`, "GET")).rejects.toMatchObject({ code: "API_CONFIGURATION" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("coalesces refresh and clears private records on account change, discarding old replies", async () => {
    const old = deferred<OwnAttendanceSummary>();
    const load = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(summary(bob));
    const history = vi.fn().mockResolvedValueOnce(page()).mockResolvedValueOnce(page(bob));
    const state = createAttendanceState(load, history, now); state.setAccount(alice);
    const pending = state.refresh(false); expect(state.refresh()).toBe(pending); await Promise.resolve();
    state.setAccount(bob); expect(state.getSnapshot().summary).toBeNull(); await state.refresh(false);
    old.resolve(summary()); await pending; expect(state.getSnapshot().summary?.studentId).toBe(bob);
    state.setAccount(null); expect(state.getSnapshot()).toMatchObject({ summary: null, page: null, busy: false });
  });
  it("does not start a queued read after unmount/account cleanup", async () => {
    const load = vi.fn(), history = vi.fn(); const state = createAttendanceState(load, history, now);
    state.setAccount(alice); const request = state.refresh(false); state.setAccount(null); await request;
    expect(load).not.toHaveBeenCalled(); expect(history).not.toHaveBeenCalled();
  });
  it("lets a newer month win, and sends interactive only for user actions", async () => {
    const old = deferred<OwnAttendancePage>();
    const load = vi.fn(async (user: string, month: string, _interactive: boolean) => summary(user, month));
    const history = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ...page(alice, "2026-10"), items: [] });
    const state = createAttendanceState(load, history, now); state.setAccount(alice); const first = state.refresh(false); await Promise.resolve();
    state.month("2026-10"); await state.refresh(); old.resolve(page()); await first;
    expect(state.getSnapshot()).toMatchObject({ month: "2026-10", page: { from: "2026-10-01" } });
    expect(load.mock.calls[0]?.[2]).toBe(false); expect(history.mock.calls[1]?.[4]).toBe(true);
  });
  it("preserves same-range data as stale on partial refresh failure and recovers on explicit retry", async () => {
    const load = vi.fn().mockResolvedValue(summary()); const history = vi.fn().mockResolvedValueOnce(page()).mockRejectedValueOnce(new ApiClientError("TIMEOUT")).mockResolvedValueOnce(page());
    const state = createAttendanceState(load, history, now); state.setAccount(alice); await state.refresh(false);
    await state.refresh(); expect(state.getSnapshot()).toMatchObject({ stale: true, busy: false, page: page() });
    await state.refresh(); expect(state.getSnapshot()).toMatchObject({ stale: false, error: null });
  });
  it("invalidates an old filter reply and does not reuse a prior cursor", async () => {
    const old = deferred<OwnAttendancePage>();
    const history = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ...page(), filter: "absent", items: [] });
    const state = createAttendanceState(async () => summary(), history, now); state.setAccount(alice);
    const request = state.refresh(false); await Promise.resolve(); state.filter("absent"); await state.refresh();
    old.resolve({ ...page(), nextCursor: "oldcursor" }); await request;
    expect(state.getSnapshot()).toMatchObject({ filter: "absent", page: { filter: "absent", items: [], nextCursor: null } });
    expect(history.mock.calls[1]?.slice(2)).toEqual(["absent", null, true]);
  });
  it("clears records on permission failure, never displaying them as empty success", async () => {
    const history = vi.fn().mockResolvedValueOnce(page()).mockRejectedValueOnce(new ApiClientError("FORBIDDEN", 403));
    const state = createAttendanceState(async () => summary(), history, now); state.setAccount(alice); await state.refresh(); await state.refresh();
    expect(state.getSnapshot()).toMatchObject({ summary: null, page: null, stale: false }); expect(state.getSnapshot().error).toContain("account");
  });
  it("honors Retry-After without polling or changing month to bypass it", async () => {
    let clock = now(); const history = vi.fn().mockRejectedValueOnce(new ApiClientError("RATE_LIMITED", 429, "2")).mockResolvedValueOnce(page());
    const state = createAttendanceState(async () => summary(), history, () => clock); state.setAccount(alice); await state.refresh();
    state.month("2026-10"); await state.refresh(); expect(history).toHaveBeenCalledTimes(1); expect(state.getSnapshot().month).toBe("2026-11");
    clock += 2001; expect(history).toHaveBeenCalledTimes(1); await state.refresh(); expect(state.getSnapshot().error).toBeNull();
  });
  it("appends only strictly older pages and requires refresh on a repeated cursor", async () => {
    const first = { ...page(), nextCursor: "opaque" };
    const history = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce({ ...page(), items: [row(bob, "2026-11-11T01:00:00.000Z")] });
    const state = createAttendanceState(async () => summary(), history, now); state.setAccount(alice); await state.refresh(); await state.more();
    expect(state.getSnapshot().page?.items).toHaveLength(2);
    const bad = createAttendanceState(async () => summary(), async () => first, now); bad.setAccount(alice); await bad.refresh(); await bad.more();
    expect(bad.getSnapshot().page?.items).toHaveLength(1); expect(bad.getSnapshot().error).toContain("changed");
  });
  it("replaces counts, marks and reservations together after correction refresh without changing the monthly scope", async () => {
    let mark: OwnAttendanceSession["mark"] = "Present";
    const loadSummary = async (): Promise<OwnAttendanceSummary> => {
      const used = mark === "Unmarked" ? 0 : 1;
      return { ...summary(), present: mark === "Present" ? 1 : 0, absent: mark === "Absent" ? 1 : 0,
        unmarked: 1 - used, markedCount: used, attendanceRate: mark === "Unmarked" ? null : mark === "Present" ? 100 : 0,
        balance: { totalSessions: 10, usedSessions: used, remainingSessions: 10 - used, unconsumedReservations: 1 - used } };
    };
    const loadPage = async (): Promise<OwnAttendancePage> => ({ ...page(), items: [{ ...row(), mark }] });
    const state = createAttendanceState(loadSummary, loadPage, now); state.setAccount(alice); await state.refresh(false);
    mark = "Absent"; await state.refresh();
    expect(state.getSnapshot()).toMatchObject({ month: "2026-11", summary: { present: 0, absent: 1, attendanceRate: 0, balance: { usedSessions: 1 } }, page: { items: [{ mark: "Absent" }] } });
    mark = "Unmarked"; await state.refresh();
    expect(state.getSnapshot()).toMatchObject({ summary: { markedCount: 0, attendanceRate: null, balance: { usedSessions: 0, remainingSessions: 10, unconsumedReservations: 1 } }, page: { items: [{ mark: "Unmarked" }] } });
  });
});


describe("renewal attendance balance decoding", () => {
  it("accepts variable package totals but rejects inconsistent, overflowing and foreign summaries", () => {
    const value = { ...summary(), balance: { totalSessions: 13, usedSessions: 11, remainingSessions: 2, unconsumedReservations: 1 } };
    expect(parseAttendanceSummary(value, alice, "2026-11").balance).toEqual(value.balance);
    expect(() => parseAttendanceSummary(value, bob, "2026-11")).toThrow();
    for (const balance of [{ ...value.balance, remainingSessions: 3 }, { ...value.balance, unconsumedReservations: 3 },
      { totalSessions: 2_147_483_648, usedSessions: 0, remainingSessions: 2_147_483_648, unconsumedReservations: 0 }]) {
      expect(() => parseAttendanceSummary({ ...value, balance }, alice, "2026-11")).toThrow();
    }
  });
});
