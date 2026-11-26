import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: {} })); vi.mock("expo-secure-store", () => ({}));
import type { OwnScheduledSession, StudentSchedulePage } from "@oak/shared";
import { ApiClientError, createApiClient } from "../../../mobile/lib/api.js";
import { scheduleMonth, scheduleDate, parseSchedulePage, parseOwnSession } from "../../../mobile/lib/schedule-api.js";
import { createScheduleState } from "../../../mobile/features/schedule/schedule-state.js";
import { intendedRoute } from "../../../mobile/features/auth/messages.js";
const alice = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; const bob = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const page = (user = alice): StudentSchedulePage => ({ studentId: user, retrievedAt: "2026-11-11T01:00:00.000Z", timezone: "Asia/Manila", availability: "no-assignments", items: [], nextCursor: null });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function session(id = alice, startsAt = "2026-11-12T01:00:00.000Z"): OwnScheduledSession {
  return { id, assignmentId: id, revisionId: id, version: 1, trainingKind: "module-1-group", program: null,
    coachName: "Synthetic Coach", areaName: "Synthetic Area", startsAt, endsAt: new Date(Date.parse(startsAt) + 90 * 60_000).toISOString(), timezone: "Asia/Manila", status: "Published", cancellationReason: null };
}
const populated = (items: readonly OwnScheduledSession[], nextCursor: string | null = null): StudentSchedulePage => ({ ...page(), availability: "scheduled", items, nextCursor });
afterEach(() => vi.useRealTimers());
describe("own Schedule contract and account/range isolation", () => {
  it("preserves Module 2 identity and rejects an Experienced program on a module class",()=>{
    const module2={...session(),trainingKind:"module-2-group" as const};
    expect(parseOwnSession(module2)).toEqual(module2);
    expect(parseSchedulePage(populated([module2]),alice,"2026-11").items[0]?.trainingKind).toBe("module-2-group");
    expect(()=>parseOwnSession({...module2,program:"mixed"})).toThrow();
  });
  it("accepts private session snapshots while rejecting unsupported kinds and invalid programs",()=>{
    const elite={...session(),trainingKind:"experienced-elite",program:"mixed",endsAt:"2026-11-12T02:15:00.000Z"};
    expect(parseOwnSession({...elite,studentIds:[bob],entitlementId:bob})).toEqual(elite);
    expect(parseSchedulePage(populated([elite as OwnScheduledSession]),alice,"2026-11").items[0]?.trainingKind).toBe("experienced-elite");
    for(const patch of [{program:null},{program:"unknown"},{trainingKind:"unknown"}])expect(()=>parseOwnSession({...elite,...patch})).toThrow();
  });
  it("uses Monday-first42day grids, leap/year boundaries and Manila midnight", () => {
    expect(scheduleMonth("2026-11")).toMatchObject({ from: "2026-10-26", to: "2026-12-06" });
    expect(scheduleMonth("2028-02").days).toContain("2028-02-29"); expect(scheduleMonth("2027-01").from).toBe("2026-12-28");
    expect(scheduleDate("2026-11-10T16:00:00.000Z")).toBe("2026-11-11");
    expect(() => scheduleMonth("2026-13")).toThrow();
  });
  it("rejects foreign, malformed and inconsistent pages while dropping private extras", () => {
    expect(parseSchedulePage({ ...page(), privateRoster: [bob] }, alice, "2026-11")).toEqual(page());
    for (const patch of [{ studentId: bob }, { items: [], availability: "scheduled" }, { nextCursor: alice }, { timezone: "UTC" }, { retrievedAt: "bad" }]) {
      expect(() => parseSchedulePage({ ...page(), ...patch }, alice, "2026-11")).toThrow();
    }
  });
  it("clears account state and discards late old-account replies", async () => {
    const old = deferred<StudentSchedulePage>(); const load = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(page(bob));
    const state = createScheduleState(load); state.setAccount(alice); const first = state.refresh(false); await Promise.resolve();
    state.setAccount(bob); await state.refresh(false); old.resolve(page(alice)); await first;
    expect(state.getSnapshot().page?.studentId).toBe(bob); state.setAccount(null); expect(state.getSnapshot().page).toBeNull();
  });
  it("lets the newest month win even if the older read finishes later", async () => {
    const old = deferred<StudentSchedulePage>(); const load = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(page());
    const state = createScheduleState(load); state.setAccount(alice); const first = state.refresh(false); await Promise.resolve();
    const nextMonth = state.getSnapshot().month === "2027-02" ? "2027-03" : "2027-02";
    state.month(nextMonth); await state.refresh(false); old.resolve({ ...page(), availability: "not-enrolled" }); await first;
    expect(state.getSnapshot()).toMatchObject({ month: nextMonth, busy: false, page: { availability: "no-assignments" } });
  });
  it("allows explicit retry after a synchronous failure without a stuck busy flag", async () => {
    const load = vi.fn().mockImplementationOnce(() => { throw new ApiClientError("NETWORK_ERROR"); }).mockResolvedValueOnce(page());
    const state = createScheduleState(load); state.setAccount(alice); await state.refresh(); expect(state.getSnapshot()).toMatchObject({ busy: false, page: null });
    await state.refresh(); expect(state.getSnapshot().page).toEqual(page()); expect(load).toHaveBeenCalledTimes(2);
  });
  it("honors rate-limit wait and makes no automatic request when it expires", async () => {
    vi.useFakeTimers(); const load = vi.fn().mockRejectedValueOnce(new ApiClientError("RATE_LIMITED", 429, "2")).mockResolvedValueOnce(page());
    const state = createScheduleState(load); state.setAccount(alice); await state.refresh(); await state.refresh(); expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2001); expect(load).toHaveBeenCalledTimes(1); await state.refresh(); expect(load).toHaveBeenCalledTimes(2);
  });
  it("allowlists only the exact Schedule login return destination", () => {
    expect(intendedRoute("/schedule")).toBe("/schedule");
    for (const value of ["/schedule?userId=foreign", "/schedule#date", ["/schedule"], "https://foreign.example/schedule"]) expect(intendedRoute(value)).toBeUndefined();
  });
  it("keeps multiple same-day sessions ordered and discards private fields on populated pages", () => {
    const first = session(); const second = session(bob, "2026-11-12T03:00:00.000Z");
    const result = parseSchedulePage(populated([{ ...first, roster: [bob] } as OwnScheduledSession, second]), alice, "2026-11");
    expect(result).toEqual(populated([first, second])); expect(result.items.map(item => scheduleDate(item.startsAt))).toEqual(["2026-11-12", "2026-11-12"]);
    for (const items of [[second, first], [first, first], [{ ...first, endsAt: first.startsAt }], [{ ...first, program: "kyorugi" }], [session(alice, "2027-01-01T01:00:00.000Z")]]) {
      expect(() => parseSchedulePage({ ...populated([]), items }, alice, "2026-11")).toThrow();
    }
  });
  it("preserves selected same-account records offline, retries, and clears them when access is denied", async () => {
    const data = populated([session()]); const load = vi.fn().mockResolvedValueOnce(data).mockRejectedValueOnce(new ApiClientError("NETWORK_ERROR"))
      .mockResolvedValueOnce(data).mockRejectedValueOnce(new ApiClientError("FORBIDDEN", 403));
    const state = createScheduleState(load); state.setAccount(alice); state.openDate("2026-11-12"); await state.refresh(false);
    await state.refresh(); expect(state.getSnapshot()).toMatchObject({ page: data, selected: "2026-11-12", busy: false }); expect(state.getSnapshot().error).toBeTruthy();
    await state.refresh(); expect(state.getSnapshot().error).toBeNull();
    await state.refresh(); expect(state.getSnapshot()).toMatchObject({ page: null, selected: null, busy: false });
  });
  it("coalesces load-more, keeps both classes and rejects a cursor that cannot advance", async () => {
    const first = session(); const second = session(bob, "2026-11-12T03:00:00.000Z"); const next = deferred<StudentSchedulePage>();
    const load = vi.fn().mockResolvedValueOnce(populated([first], alice)).mockReturnValueOnce(next.promise)
      .mockResolvedValueOnce(populated([first], alice)).mockResolvedValueOnce(populated([first], alice));
    const state = createScheduleState(load); state.setAccount(alice); state.openDate("2026-11-12"); await state.refresh(false);
    const more = state.more(); expect(state.more()).toBe(more); await Promise.resolve();
    next.resolve(populated([second])); await more; expect(state.getSnapshot().page?.items).toEqual([first, second]);
    await state.refresh(); await state.more(); expect(state.getSnapshot().page?.items).toEqual([first]); expect(state.getSnapshot().error).toBeTruthy();
  });
  it("uses the new Manila month on a new account view across midnight without a network timer", () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-30T15:59:59.000Z")); const load = vi.fn(); const state = createScheduleState(load);
    state.setAccount(alice); expect(state.getSnapshot().month).toBe("2026-11");
    vi.setSystemTime(new Date("2026-11-30T16:00:00.000Z")); state.setAccount(null); state.setAccount(bob);
    expect(state.getSnapshot()).toMatchObject({ month: "2026-12", selected: null, page: null }); expect(load).not.toHaveBeenCalled();
  });
  it("invalidates a pending calendar request when Home selects another month", async () => {
    const old = deferred<StudentSchedulePage>(); const load = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(page());
    const state = createScheduleState(load); state.setAccount(alice); state.openDate("2026-11-12"); const previous = state.refresh(false); await Promise.resolve();
    state.openDate("2027-01-02"); await state.refresh(false); old.resolve(populated([session()]));
    await previous; expect(state.getSnapshot()).toMatchObject({ month: "2027-01", selected: "2027-01-02", page: page() });
  });
  it("allows only reviewed own query shapes before touching authenticated transport", async () => {
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
    const client = createApiClient({ baseUrl: () => "https://synthetic.example.test/api/v1", fetch: transport, readToken: async () => "synthetic" });
    await client.request(`/student/schedule?from=2026-11-01&to=2026-11-30&limit=50&cursor=${alice}&activity=interactive`, "GET");
    await client.request("/student/schedule/changes?limit=20", "GET");
    for (const url of [`/student/schedule/changes?limit=20&userId=${bob}`, "/student/schedule?from=2026-11-01&to=2026-11-30&limit=500", "/student/schedule/changes?limit=20#foreign"]) {
      await expect(client.request(url, "GET")).rejects.toMatchObject({ code: "API_CONFIGURATION" });
    }
    expect(transport).toHaveBeenCalledTimes(2);
  });
});
