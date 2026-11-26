import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminAttendanceDetail, AdminAttendancePage, AttendanceMarkReceipt, MarkAttendanceRequest } from "../../../../packages/shared/src/attendance.js";
import { AttendanceFailure, buildAttendanceReview, createAttendanceClient, parseAttendanceDetail, parseAttendancePage,
  attendanceToday, attendanceTime, type AttendanceClient } from "../../../web/src/components/admin/attendance/attendance-client.js";
import { createAttendanceState } from "../../../web/src/components/admin/attendance/attendance-state.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const date = "2026-11-13";
function detail(): AdminAttendanceDetail {
  return { retrievedAt: "2026-11-13T04:00:00.000Z", session: { id: id(1), version: 3, status: "Published",
    startsAt: "2026-11-13T01:00:00.000Z", endsAt: "2026-11-13T02:30:00.000Z", timezone: "Asia/Manila",
    trainingKind: "module-1-group", program: null, coachName: "Demo Coach", areaName: "Demo Area", canMark: true,
    counts: { total: 2, present: 0, absent: 1, unmarked: 1 } }, roster: [
    { assignmentId: id(2), studentId: id(3), studentName: "Demo One", entitlementId: id(4), attendanceId: null,
      attendanceVersion: 0, mark: "Unmarked", medicalCreditState: null,
      balance: { totalSessions: 10, usedSessions: 0, remainingSessions: 10, unconsumedReservations: 1 } },
    { assignmentId: id(5), studentId: id(6), studentName: "Demo Two", entitlementId: id(7), attendanceId: id(8),
      attendanceVersion: 1, mark: "Absent", medicalCreditState: "Available",
      balance: { totalSessions: 10, usedSessions: 1, remainingSessions: 9, unconsumedReservations: 0 } },
  ] };
}
function page(): AdminAttendancePage { const row = detail(); return { date, timezone: "Asia/Manila", retrievedAt: row.retrievedAt, items: [row.session], nextCursor: null }; }
function receipt(input: MarkAttendanceRequest): AttendanceMarkReceipt {
  return { operationId: input.operationId, sessionId: id(1), sessionVersion: input.expectedSessionVersion,
    changes: input.changes.map((row, i) => ({ assignmentId: row.assignmentId, attendanceId: id(20 + i), revisionId: id(30 + i),
      entryId: id(40 + i), medicalCreditRevisionId: null, version: row.expectedAttendanceVersion + 1, mark: row.mark,
      debitDelta: 1, medicalCreditState: null, balance: { totalSessions: 10, usedSessions: 1, remainingSessions: 9, unconsumedReservations: 0 } })) };
}
function harness() {
  const list = vi.fn<AttendanceClient["list"]>().mockResolvedValue(page());
  const read = vi.fn<AttendanceClient["detail"]>().mockResolvedValue(detail());
  const save = vi.fn<AttendanceClient["save"]>().mockImplementation(async (_session, input) => receipt(input));
  const operation = vi.fn<AttendanceClient["operation"]>().mockResolvedValue(null);
  const identity = vi.fn<AttendanceClient["identity"]>().mockResolvedValue(id(100));
  let nonce = 200;
  const state = createAttendanceState(date, { list, detail: read, save, operation, identity }, () => id(nonce++));
  state.setAccount(id(100));
  return { state, list, read, save, operation, identity, async ready() { await state.loadDay(date); await state.select(id(1)); },
    review() { state.edit(id(2), "Present"); expect(state.review()).toBe(true); return state.getSnapshot().review!; } };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("Admin Attendance reviewed browser lifecycle", () => {
  it("reviews only explicit changes, requires correction reasons and shows reversal/credit effects", () => {
    const source = detail(); const before = JSON.stringify(source);
    expect(() => buildAttendanceReview(source, {}, id(200))).toThrow("Choose at least one");
    expect(() => buildAttendanceReview(source, { [id(5)]: { mark: "Unmarked", reason: " " } }, id(200))).toThrow("correction reason");
    const review = buildAttendanceReview(source, { [id(5)]: { mark: "Unmarked", reason: "  Incorrect record  " } }, id(200));
    expect(review.request.changes).toEqual([{ assignmentId: id(5), expectedAttendanceVersion: 1, mark: "Unmarked", correctionReason: "Incorrect record" }]);
    expect(review.rows[0]).toMatchObject({ delta: -1, usedAfter: 0, remainingAfter: 10, reservedAfter: 1, voidCredit: true });
    expect(buildAttendanceReview(source, { [id(5)]: { mark: "Present", reason: "Correction" } }, id(201)).rows[0]?.delta).toBe(0);
    expect(JSON.stringify(source)).toBe(before);
  });

  it("sends one confirmation and preserves committed success if the current roster refresh fails", async () => {
    const h = harness(); await h.ready(); h.review();
    h.read.mockRejectedValueOnce(new AttendanceFailure(0, "Could not refresh."));
    await Promise.all([h.state.confirm(), h.state.confirm()]);
    expect(h.save).toHaveBeenCalledTimes(1); expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.state.getSnapshot()).toMatchObject({ pending: null, stale: true, choices: {} });
    expect(h.state.getSnapshot().notice).toContain("Attendance was saved");
    expect(h.state.getSnapshot().lastReceipt).not.toBeNull();
  });

  it("locks an unknown save, checks without posting, and retries only the exact original intent", async () => {
    const h = harness(); await h.ready(); const intent = h.review();
    h.save.mockRejectedValueOnce(new AttendanceFailure(502, "Unknown result")); await h.state.confirm();
    h.state.edit(id(2), "Absent"); await h.state.loadDay("2026-11-14"); await h.state.retryOriginal();
    expect(h.state.guardNavigation()).toBe(false); expect(h.state.review()).toBe(false);
    expect(h.save).toHaveBeenCalledTimes(1); expect(h.list).toHaveBeenCalledTimes(1);
    await h.state.checkOriginal(); expect(h.operation).toHaveBeenCalledWith(id(1), intent.request);
    expect(h.save).toHaveBeenCalledTimes(1); expect(h.state.getSnapshot().canRetryOriginal).toBe(true);
    await h.state.retryOriginal(); expect(h.save).toHaveBeenNthCalledWith(2, id(1), intent.request);
    expect(h.state.getSnapshot().pending).toBeNull();
  });

  it("recovers a committed original without another POST and refuses a different receipt", async () => {
    const h = harness(); await h.ready(); const intent = h.review();
    h.save.mockRejectedValueOnce(new AttendanceFailure(0, "Timed out")); await h.state.confirm();
    h.operation.mockResolvedValueOnce({ ...receipt(intent.request), operationId: id(999) });
    await h.state.checkOriginal(); expect(h.state.getSnapshot().pending?.request).toEqual(intent.request);
    h.operation.mockResolvedValueOnce(receipt(intent.request)); await h.state.checkOriginal();
    expect(h.save).toHaveBeenCalledTimes(1); expect(h.state.getSnapshot().pending).toBeNull();
  });

  it("preserves choices after conflict and requires reload plus a fresh review", async () => {
    const h = harness(); await h.ready(); const original = h.review();
    h.save.mockRejectedValueOnce(new AttendanceFailure(409, "Reload the roster", 0, "ATTENDANCE_CONFLICT")); await h.state.confirm();
    expect(h.state.getSnapshot()).toMatchObject({ stale: true, pending: null }); expect(h.state.review()).toBe(false);
    const source = detail(); const fresh = { ...source, roster: [{ ...source.roster[0]!, attendanceId: id(70), attendanceVersion: 1 }, source.roster[1]!] };
    h.read.mockResolvedValueOnce(fresh); await h.state.select(id(1), true, true);
    h.state.edit(id(2), "Present", "Reviewed newer record"); expect(h.state.review()).toBe(true);
    expect(h.state.getSnapshot().review?.request.operationId).not.toBe(original.request.operationId);
    expect(h.state.getSnapshot().review?.request.changes[0]?.expectedAttendanceVersion).toBe(1);
  });

  it("honours cooldown without automatic retry and clears private state when identity changes", async () => {
    vi.useFakeTimers(); const h = harness(); await h.ready(); h.review();
    h.save.mockRejectedValueOnce(new AttendanceFailure(429, "Wait", 5)); await h.state.confirm();
    await h.state.loadDay(date); expect(h.list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5001); expect(h.list).toHaveBeenCalledTimes(1);
    h.identity.mockResolvedValueOnce(id(101)); await h.state.verifyIdentity();
    expect(h.state.getSnapshot()).toMatchObject({ denied: "changed", page: null, detail: null, choices: {}, pending: null });
  });

  it("discards late responses after account disposal and hides records during failed identity verification", async () => {
    const h = harness(); let resolve!: (value: AdminAttendancePage) => void;
    h.list.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const waiting = h.state.loadDay(date); await Promise.resolve(); h.state.setAccount(null); resolve(page()); await waiting;
    expect(h.state.getSnapshot().page).toBeNull();
    const next = harness(); await next.ready(); next.identity.mockRejectedValueOnce(new AttendanceFailure(0, "Retry verification"));
    await next.state.verifyIdentity(); expect(next.state.getSnapshot().identityStale).toBe(true);
    next.state.edit(id(2), "Present"); expect(next.state.isDirty()).toBe(false);
    await next.state.verifyIdentity(); expect(next.state.getSnapshot().identityStale).toBe(false);
  });
});

describe("Attendance browser response and transport boundary", () => {
  it("accepts marking exactly at start and during class while keeping future classes read-only", () => {
    const row = detail();
    expect(parseAttendanceDetail({ ...row, retrievedAt: row.session.startsAt }, id(1)).session.canMark).toBe(true);
    expect(parseAttendanceDetail({ ...row, retrievedAt: "2026-11-13T01:30:00.000Z" }, id(1)).session.canMark).toBe(true);
    const future = { ...page(), retrievedAt: "2026-11-13T00:59:59.999Z", items: [{ ...row.session, canMark: false }] };
    expect(parseAttendancePage(future, date).items[0]?.canMark).toBe(false);
    expect(() => parseAttendancePage({ ...future, items: [row.session] }, date)).toThrow(AttendanceFailure);
  });

  it("rejects wrong scopes and inconsistent balances, stripping unknown private fields", () => {
    expect(parseAttendanceDetail({ ...detail(), privateKey: "hidden" }, id(1))).toEqual(detail());
    expect(() => parseAttendanceDetail(detail(), id(99))).toThrow(AttendanceFailure);
    const source = detail(); const invalid = { ...source, roster: [{ ...source.roster[0]!, balance: { ...source.roster[0]!.balance, remainingSessions: 2 } }, source.roster[1]!] };
    expect(() => parseAttendanceDetail(invalid, id(1))).toThrow(AttendanceFailure);
    expect(() => parseAttendancePage(page(), "2026-11-14")).toThrow(AttendanceFailure);
    expect(attendanceToday("2026-11-13T16:00:00.000Z")).toBe("2026-11-14");
    expect(attendanceTime({ startsAt: "2026-11-13T15:30:00.000Z", endsAt: "2026-11-13T16:30:00.000Z" })).toContain("2026-11-14");
  });

  it("uses fixed same-origin reads, safe errors and explicit Retry-After backpressure", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ message: "secret SQL" }), { status: 429, headers: { "Retry-After": "5" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify(page()))); vi.stubGlobal("fetch", fetcher);
    const client = createAttendanceClient(); await expect(client.list(date, null, false)).rejects.toMatchObject({ status: 429, retryAfterSeconds: 5 });
    await expect(client.list(date, null, false)).rejects.not.toThrow("secret SQL"); expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5001); expect(fetcher).toHaveBeenCalledTimes(1);
    await client.list(date, null, true);
    expect(fetcher.mock.calls[1]?.[0]).toBe(`/api/admin/attendance/sessions?date=${date}&limit=20&activity=interactive`);
    expect(fetcher.mock.calls[1]?.[1]).toMatchObject({ credentials: "same-origin", cache: "no-store" });
    expect(fetcher.mock.calls[1]?.[1].headers).not.toHaveProperty("Authorization");
  });

  it("aborts a stalled request after twelve seconds without retrying", async () => {
    vi.useFakeTimers(); const fetcher = vi.fn((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(new Error("private diagnostic")), { once: true });
    })); vi.stubGlobal("fetch", fetcher);
    const failed = expect(createAttendanceClient().list(date, null, false)).rejects.toMatchObject({ status: 0 });
    await vi.advanceTimersByTimeAsync(12001); await failed; expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("bounds actual UTF-8 correction bytes before sending and hides upstream diagnostics", async () => {
    const changes = Array.from({ length: 10 }, (_, index) => ({ assignmentId: id(index + 300), expectedAttendanceVersion: 1,
      mark: "Present" as const, correctionReason: "界".repeat(300) }));
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: "private database detail" }), { status: 500 }));
    vi.stubGlobal("fetch", fetcher); const client = createAttendanceClient();
    await expect(client.save(id(1), { operationId: id(200), expectedSessionVersion: 3, confirmed: true, changes })).rejects.toMatchObject({ status: 413 });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(client.list(date, null, false)).rejects.not.toThrow("private database detail");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});


describe("renewal package balances remain independent of roster capacity", () => {
  it("accepts more than ten package sessions while still refusing more than ten students", () => {
    const value = detail(); const first = value.roster[0]!;
    const row = { ...first, balance: { totalSessions: 13, usedSessions: 11, remainingSessions: 2, unconsumedReservations: 1 } };
    expect(parseAttendanceDetail({ ...value, roster: [row, value.roster[1]!] }, value.session.id).roster[0]?.balance).toEqual(row.balance);
    expect(() => parseAttendanceDetail({ ...value, roster: [{ ...row, balance: { ...row.balance, remainingSessions: 3 } }, value.roster[1]!] }, value.session.id)).toThrow();
    expect(() => parseAttendanceDetail({ ...value, session: { ...value.session, counts: { total: 11, present: 0, absent: 0, unmarked: 11 } },
      roster: Array.from({ length: 11 }, (_, index) => ({ ...first, assignmentId: id(500 + index), studentId: id(600 + index) })) }, value.session.id)).toThrow();
  });
});
