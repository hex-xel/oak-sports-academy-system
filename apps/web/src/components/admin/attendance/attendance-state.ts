import type { AdminAttendancePage, AdminAttendanceDetail, AttendanceMark, AttendanceMarkReceipt } from "@shared/attendance";
import { AttendanceFailure, buildAttendanceReview, createAttendanceClient, attendanceOperationId, parseAttendanceReceipt,
  type AttendanceClient, type AttendanceChoice, type AttendanceReview } from "./attendance-client";

/** Account-local Admin UI snapshot; private drafts and pending operations never leave memory. */
export type AttendanceView = Readonly<{
  date: string; page: AdminAttendancePage | null; selectedId: string | null; detail: AdminAttendanceDetail | null;
  choices: Readonly<Record<string, AttendanceChoice>>; review: AttendanceReview | null; pending: AttendanceReview | null;
  listBusy: boolean; detailBusy: boolean; saving: boolean; recovering: boolean; checkingIdentity: boolean; identityStale: boolean;
  stale: boolean; canRetryOriginal: boolean; retryAt: number; denied: number | "changed" | null;
  error: string | null; errorScope: "list" | "detail" | "save" | "identity" | null; notice: string | null; lastReceipt: AttendanceMarkReceipt | null;
}>;
const blank = (date: string): AttendanceView => ({ date, page: null, selectedId: null, detail: null, choices: {}, review: null, pending: null,
  listBusy: false, detailBusy: false, saving: false, recovering: false, checkingIdentity: false, identityStale: false, stale: false,
  canRetryOriginal: false, retryAt: 0, denied: null, error: null, errorScope: null, notice: null, lastReceipt: null });

/**
 * Create one account-keyed real-data Attendance interaction lifecycle.
 * @param initialDate Server-rendered Manila date. @param client Validated fixed transport; injectable for focused tests.
 * @param newOperation Cryptographic UUID factory; injectable deterministic test IDs.
 * @returns Observable loads/drafts/review/save/recovery actions; unknown saves lock original intent.
 * @throws No transport errors escape async actions; safe feedback is published. No persistence, polling or automatic POST retry.
 * @remarks setAccount(null) invalidates late responses and clears private memory. Successful saves
 * refresh only the selected roster; refresh failure never relabels a committed save as failed.
 */
export function createAttendanceState(initialDate: string, client: AttendanceClient = createAttendanceClient(), newOperation = attendanceOperationId) {
  let account: string | null = null; let generation = 0; let state = blank(initialDate);
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<AttendanceView>) => { state = { ...state, ...patch }; listeners.forEach(fn => fn()); };
  const current = (epoch: number) => account !== null && epoch === generation;
  const dirty = () => !!state.detail?.roster.some(row => state.choices[row.assignmentId] && state.choices[row.assignmentId]!.mark !== row.mark);
  const cooling = () => Date.now() < state.retryAt;
  const blocked = () => !account || state.denied !== null || state.identityStale || state.checkingIdentity || cooling();
  const busy = () => state.listBusy || state.detailBusy || state.saving || state.recovering;
  function deny(status: number | "changed", message: string) {
    generation++; account = null; state = { ...blank(state.date), denied: status, error: message, errorScope: "identity" }; listeners.forEach(fn => fn());
  }
  function report(error: unknown, scope: AttendanceView["errorScope"]) {
    const failure = error instanceof AttendanceFailure ? error : new AttendanceFailure(0, "Could not load attendance. Please retry.");
    if (failure.status === 401 || failure.status === 403) { deny(failure.status, failure.message); return; }
    publish({ error: failure.message, errorScope: scope,
      retryAt: Math.max(state.retryAt, Date.now() + failure.retryAfterSeconds * 1000) });
  }
  async function select(id: string, interactive = false, force = false, afterSave = false) {
    if (blocked() || busy() || state.pending) return;
    const cached = state.page?.items.find(row => row.id === id);
    if (!cached && state.detail?.session.id !== id) return;
    const same = state.selectedId === id;
    if (!same && dirty()) { publish({ error: "Save or discard your choices before selecting another class.", errorScope: "detail" }); return; }
    publish({ selectedId: id, review: null, error: null, errorScope: null,
      ...(same ? {} : { detail: null, choices: {}, stale: false, lastReceipt: null, notice: null }) });
    if (cached && !cached.canMark && !force) {
      publish({ detail: null, notice: "Attendance opens when the class starts. Reload class availability then." }); return;
    }
    const epoch = generation; publish({ detailBusy: true });
    try {
      await Promise.resolve(); if (!current(epoch)) return;
      const detail = await client.detail(id, interactive); if (!current(epoch) || state.selectedId !== id) return;
      const preserved = Object.fromEntries(Object.entries(state.choices).filter(([key]) => detail.roster.some(row => row.assignmentId === key)));
      publish({ detail, choices: preserved, stale: false,
        page: state.page ? { ...state.page, items: state.page.items.map(row => row.id === id ? detail.session : row) } : null,
        notice: afterSave ? "Attendance saved. Current marks and balances are refreshed." : dirty() ? "Current records reloaded. Review your preserved choices." : null });
    } catch (error) {
      if (!current(epoch)) return;
      report(error, "detail");
      if (current(epoch)) publish({ stale: true,
        ...(afterSave ? { notice: "Attendance was saved. Current records could not refresh; reload the roster before another change." } : {}) });
    } finally { if (current(epoch)) publish({ detailBusy: false }); }
  }
  async function loadDay(date: string, more = false, interactive = false) {
    if (blocked() || busy() || state.pending) return;
    if (dirty()) { publish({ error: "Save or discard your choices before changing the date or class list.", errorScope: "list" }); return; }
    const cursor = more ? state.page?.nextCursor ?? null : null; if (more && !cursor) return;
    const epoch = generation; const previous = state.page;
    publish({ date, listBusy: true, error: null, errorScope: null, review: null,
      ...(more ? {} : { page: null, selectedId: null, detail: null, choices: {}, stale: false, notice: null, lastReceipt: null }) });
    try {
      await Promise.resolve(); if (!current(epoch)) return;
      const page = await client.list(date, cursor, interactive); if (!current(epoch)) return;
      if (cursor && page.nextCursor === cursor) throw new AttendanceFailure(409, "The class list changed. Reload the day before continuing.");
      const items = more && previous ? [...new Map([...previous.items, ...page.items].map(row => [row.id, row])).values()]
        .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id)) : page.items;
      publish({ page: { ...page, items } });
    } catch (error) { if (current(epoch)) report(error, "list"); }
    finally { if (current(epoch)) publish({ listBusy: false }); }
  }
  async function committed(receipt: AttendanceMarkReceipt, intent: AttendanceReview) {
    const checked = parseAttendanceReceipt(receipt, intent);
    if (checked.changes.some(row => row.debitDelta !== intent.rows.find(item => item.assignmentId === row.assignmentId)?.delta)) throw new AttendanceFailure(502, "The original save result could not be matched. Check it again.");
    publish({ pending: null, review: null, choices: {}, saving: false, recovering: false, canRetryOriginal: false, stale: true,
      error: null, errorScope: null, lastReceipt: checked, notice: "Attendance saved. Refreshing current records…" });
    await select(intent.sessionId, false, true, true);
    if (state.stale && state.error === null && state.denied === null) publish({ notice: "Attendance saved. Reload the roster before another change." });
  }
  async function attempt(intent: AttendanceReview, retryOriginal: boolean) {
    const epoch = generation;
    publish({ saving: true, pending: intent, review: null, error: null, errorScope: null, canRetryOriginal: false });
    try {
      const receipt = await client.save(intent.sessionId, intent.request); if (!current(epoch)) return;
      await committed(receipt, intent);
    } catch (error) {
      if (!current(epoch)) return;
      const failure = error instanceof AttendanceFailure ? error : new AttendanceFailure(0, "The save result is unknown. Check the original operation.");
      report(failure, "save"); if (!current(epoch)) return;
      const uncertain = failure.status === 0 || failure.status >= 500 ||
        (retryOriginal && !(failure.status === 409 && failure.code === "ATTENDANCE_CONFLICT"));
      publish({ pending: uncertain ? intent : null, saving: false, stale: uncertain || failure.status === 409,
        ...(uncertain ? { error: "The save result is unknown. Keep this original operation and check its result before another change." } : {}) });
    } finally { if (current(epoch) && state.saving) publish({ saving: false }); }
  }
  return {
    getSnapshot: () => state,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    isDirty: dirty,
    guardNavigation() {
      if (!dirty() && !state.pending) return true;
      publish({ error: state.pending ? "Check the original save result before leaving Attendance." : "Save or discard your choices before leaving Attendance.", errorScope: "detail" });
      return false;
    },
    setAccount(id: string | null) { if (id === account) return; account = id; generation++; state = blank(initialDate); listeners.forEach(fn => fn()); },
    loadDay,
    select,
    edit(id: string, value: AttendanceMark, reason?: string) {
      if (blocked() || busy() || state.pending || state.review || state.stale) return;
      const row = state.detail?.roster.find(row => row.assignmentId === id); if (!row) return;
      publish({ choices: { ...state.choices, [id]: { mark: value, reason: reason === undefined ? state.choices[id]?.reason ?? "" : reason.slice(0, 300) } }, error: null, errorScope: null, notice: null });
    },
    discard() { if (blocked() || busy() || state.pending) return; publish({ choices: {}, review: null, error: null, errorScope: null, notice: "Unsaved choices discarded." }); },
    review() {
      if (blocked() || busy() || state.pending || state.stale || !state.detail) return false;
      try { publish({ review: buildAttendanceReview(state.detail, state.choices, newOperation()), error: null, errorScope: null }); return true; }
      catch (error) { report(error, "save"); if (error instanceof AttendanceFailure && error.status === 409) publish({ stale: true }); return false; }
    },
    cancelReview() { if (!state.saving && !state.pending) publish({ review: null }); },
    async confirm() { if (blocked() || busy() || state.pending || !state.review) return; await attempt(state.review, false); },
    async checkOriginal() {
      if (blocked() || busy() || !state.pending) return;
      const intent = state.pending; const epoch = generation; publish({ recovering: true, error: null, errorScope: null, canRetryOriginal: false });
      try {
        const receipt = await client.operation(intent.sessionId, intent.request); if (!current(epoch)) return;
        if (receipt) await committed(receipt, intent);
        else publish({ recovering: false, canRetryOriginal: true, notice: "No committed receipt was found yet. Check again or explicitly retry this same original operation; a new batch remains locked." });
      } catch (error) { if (current(epoch)) report(error, "save"); }
      finally { if (current(epoch) && state.recovering) publish({ recovering: false }); }
    },
    async retryOriginal() { if (blocked() || busy() || !state.pending || !state.canRetryOriginal) return; await attempt(state.pending, true); },
    async verifyIdentity() {
      if (!account || state.denied !== null || state.checkingIdentity || cooling()) return;
      const epoch = generation; const expected = account; publish({ checkingIdentity: true, identityStale: true, review: null });
      try {
        const actual = await client.identity(); if (!current(epoch)) return;
        if (actual !== expected) { deny("changed", "Your Admin account changed. Reload this page before continuing."); return; }
        publish({ identityStale: false, ...(state.errorScope === "identity" ? { error: null, errorScope: null } : {}) });
      } catch (error) { if (current(epoch)) report(error, "identity"); }
      finally { if (current(epoch)) publish({ checkingIdentity: false }); }
    },
  };
}
