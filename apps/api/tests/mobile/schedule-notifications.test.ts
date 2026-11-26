import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: {} })); vi.mock("expo-secure-store", () => ({}));
import { ApiClientError } from "../../../mobile/lib/api.js";
import { parseScheduleChanges } from "../../../mobile/lib/schedule-changes-api.js";
import { scheduleSelection } from "../../../mobile/lib/schedule-selection.js";
import { createScheduleChangeState } from "../../../mobile/features/notifications/schedule-change-state.js";
import { createScheduleState } from "../../../mobile/features/schedule/schedule-state.js";
const alice = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; const bob = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const instant = "2026-11-12T01:00:00.000Z";
const session = { id: alice, assignmentId: bob, revisionId: alice, version: 1, trainingKind: "module-1-group", program: null,
  coachName: "Coach", areaName: "Area", startsAt: instant, endsAt: "2026-11-12T02:30:00.000Z", timezone: "Asia/Manila", status: "Published", cancellationReason: null };
const event = { id: bob, sessionId: alice, assignmentId: bob, revisionId: alice, kind: "Assigned", before: null, after: session, createdAt: instant };
const page = (user = alice) => ({ studentId: user, retrievedAt: instant, items: [event], nextCursor: null });
afterEach(() => vi.useRealTimers());
describe("independent own schedule notifications and local calendar selection", () => {
  it("renders truthful Changed/Cancelled history contracts and rejects reversed or cancelled before snapshots", () => {
    const before = { ...session, revisionId: bob }; const after = { ...session, version: 2, startsAt: "2026-11-12T03:00:00.000Z", endsAt: "2026-11-12T04:30:00.000Z" };
    const changed = { ...event, kind: "Changed", before, after };
    expect(parseScheduleChanges({ ...page(), items: [changed] }, alice).items[0]).toEqual(changed);
    const cancelled = { ...event, kind: "Cancelled", before, after: { ...session, version: 2, status: "Cancelled", cancellationReason: "Synthetic cancellation" } };
    expect(parseScheduleChanges({ ...page(), items: [cancelled] }, alice).items[0]).toEqual(cancelled);
    for (const invalid of [{ ...changed, before: null }, { ...changed, before: { ...before, version: 3 } }, { ...changed, before: cancelled.after }]) {
      expect(() => parseScheduleChanges({ ...page(), items: [invalid] }, alice)).toThrow();
    }
  });
  it("allowlists public snapshots and refuses foreign/inconsistent event contracts", () => {
    expect(parseScheduleChanges({ ...page(), privateRoster: [bob], items: [{ ...event, providerSecret: "discard", after: { ...session, classmates: [bob] } }] }, alice)).toEqual(page());
    for (const patch of [{ studentId: bob }, { items: [{ ...event, sessionId: bob }] }, { items: [{ ...event, kind: "Cancelled" }] }, { items: [event, event] }, { nextCursor: alice }]) {
      expect(() => parseScheduleChanges({ ...page(), ...patch }, alice)).toThrow();
    }
  });
  it("accepts real leap dates only and rejects repeated/external selection input", () => {
    expect(scheduleSelection("2028-02-29")).toBe("2028-02-29");
    for (const value of ["2026-02-29", "2026-11-31", ["2026-11-12"], "https://example.com", "2026-11-12#x", undefined]) expect(scheduleSelection(value)).toBeNull();
  });
  it("selects Home's month/date through fresh own reads without accepting an identity hint", async () => {
    const load = vi.fn().mockImplementation(async (user: string) => ({ studentId: user, retrievedAt: instant, timezone: "Asia/Manila", availability: "no-assignments", items: [], nextCursor: null }));
    const state = createScheduleState(load); state.setAccount(alice); state.openDate("2028-02-29"); await state.refresh(false);
    expect(state.getSnapshot()).toMatchObject({ month: "2028-02", selected: "2028-02-29" });
    expect(load).toHaveBeenCalledWith(alice, "2028-02", null, false);
    state.openDate(["2029-01-01"]); expect(state.getSnapshot().selected).toBe("2028-02-29");
  });
  it("discards old-account feed replies and clears private updates on denied access", async () => {
    let resolve!: (value: unknown) => void; const old = new Promise(done => { resolve = done; });
    const load = vi.fn().mockReturnValueOnce(old).mockResolvedValueOnce(page(bob)).mockRejectedValueOnce(new ApiClientError("FORBIDDEN", 403));
    const state = createScheduleChangeState(load); state.setAccount(alice); const first = state.load(); await Promise.resolve();
    state.setAccount(bob); await state.load(); resolve(page()); await first; expect(state.getSnapshot().page?.studentId).toBe(bob);
    await state.load(true); expect(state.getSnapshot().page).toBeNull();
  });
  it("preserves same-account data and retries after a synchronous failure", async () => {
    const load = vi.fn().mockResolvedValueOnce(page()).mockImplementationOnce(() => { throw new Error("offline"); }).mockResolvedValueOnce(page());
    const state = createScheduleChangeState(load); state.setAccount(alice); await state.load(); await state.load(true);
    expect(state.getSnapshot()).toMatchObject({ page: page(), busy: false }); expect(state.getSnapshot().error).toBeTruthy();
    await state.load(true); expect(state.getSnapshot().error).toBeNull();
  });
  it("uses its own continuation and respects429 without automatic retries", async () => {
    vi.useFakeTimers(); const load = vi.fn().mockResolvedValueOnce({ ...page(), nextCursor: bob }).mockRejectedValueOnce(new ApiClientError("RATE_LIMITED", 429, "2")).mockResolvedValueOnce({ ...page(), items: [] });
    const state = createScheduleChangeState(load); state.setAccount(alice); await state.load(); await state.load(true, true);
    expect(load).toHaveBeenLastCalledWith(alice, bob, true); await state.load(true); expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2001); expect(load).toHaveBeenCalledTimes(2); await state.load(true); expect(load).toHaveBeenLastCalledWith(alice, null, true);
  });
});
