import type { AttendanceFilter, OwnAttendancePage, OwnAttendanceSummary } from "@oak/shared";
import { ApiClientError } from "../../lib/api";
import { attendanceMonth, attendanceToday, compareAttendance, fetchAttendancePage, fetchAttendanceSummary } from "../../lib/attendance-api";

/** Ephemeral account/month projection; retained values after a failed refresh are explicitly stale. */
export type AttendanceViewState = Readonly<{
  month: string; filter: AttendanceFilter; summary: OwnAttendanceSummary | null; page: OwnAttendancePage | null;
  busy: boolean; error: string | null; retryAt: number; stale: boolean;
}>;
/**
 * Create own attendance state with injectable read adapters/clock for native-free verification.
 * Returns explicit account/range/filter/refresh/pagination actions and an observable snapshot.
 * No persistence, polling or mutation; stale generations cannot publish or start queued transport.
 */
export function createAttendanceState(loadSummary = fetchAttendanceSummary, loadPage = fetchAttendancePage, now = Date.now) {
  let account: string | null = null, generation = 0;
  let state: AttendanceViewState = { month: attendanceToday(now()), filter: "all", summary: null, page: null, busy: false, error: null, retryAt: 0, stale: false };
  const listeners = new Set<() => void>(); let pending: Promise<void> | null = null;
  const publish = (patch: Partial<AttendanceViewState>) => { state = { ...state, ...patch }; listeners.forEach(fn => fn()); };
  function read(interactive: boolean, more = false): Promise<void> {
    if (!account || state.retryAt > now()) return Promise.resolve();
    if (pending) return pending;
    const user = account, stamp = generation, { month, filter, page: previous } = state;
    const cursor = more ? previous?.nextCursor ?? null : null;
    if (more && !cursor) return Promise.resolve();
    publish({ busy: true, error: null });
    const current = () => stamp === generation && account === user;
    pending = Promise.resolve().then(async () => {
      if (!current()) return;
      try {
        // A full read is committed as one pair, so a partial failure cannot pair new counts with old history.
        const [summary, page] = await Promise.all([
          more ? Promise.resolve(state.summary) : loadSummary(user, month, interactive),
          loadPage(user, month, filter, cursor, interactive),
        ]);
        if (!current()) return;
        if (more && previous) {
          const last = previous.items[previous.items.length - 1];
          if (page.nextCursor === cursor || page.items.some(row => previous.items.some(old => old.assignmentId === row.assignmentId)) ||
            (last && page.items[0] && compareAttendance(last, page.items[0]) <= 0)) throw new ApiClientError("ATTENDANCE_CONFLICT", 409);
        }
        publish({ summary, page: more && previous ? { ...page, items: [...previous.items, ...page.items] } : page, stale: false, retryAt: 0 });
      } catch (e) {
        if (!current()) return;
        const error = e instanceof ApiClientError ? e : new ApiClientError("INVALID_RESPONSE");
        const denied = error.status === 401 || error.status === 403;
        const seconds = error.retryAfter && /^\d{1,6}$/.test(error.retryAfter) ? Math.max(1, Number(error.retryAfter)) : 60;
        publish({ ...(denied ? { summary: null, page: null } : {}), stale: !denied && !!state.summary,
          retryAt: error.status === 429 ? now() + seconds * 1000 : state.retryAt,
          error: denied ? "Attendance is unavailable for this account. Return to Profile to check your session."
            : error.status === 429 ? "Too many requests. Wait before retrying."
            : error.code === "ATTENDANCE_CONFLICT" ? "Attendance changed. Refresh the records before continuing."
            : error.code === "NETWORK_ERROR" ? "Unable to connect. Check your connection, then retry."
            : error.code === "TIMEOUT" ? "Attendance is taking longer than expected. Please retry."
            : "Could not load attendance. Please retry." });
      } finally { if (current()) { pending = null; publish({ busy: false }); } }
    });
    return pending;
  }
  function reset(patch: Partial<AttendanceViewState>) {
    generation++; pending = null; publish({ summary: null, page: null, busy: false, error: null, stale: false, ...patch });
  }
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setAccount: (value: string | null) => { if (account !== value) { account = value; reset({}); } },
    month: (value: string) => { attendanceMonth(value); if (value !== state.month && state.retryAt <= now()) { reset({ month: value }); void read(true); } },
    filter: (value: AttendanceFilter) => { if (value !== state.filter && state.retryAt <= now()) { reset({ filter: value }); void read(true); } },
    refresh: (interactive = true) => read(interactive),
    more: () => read(true, true),
  };
}
