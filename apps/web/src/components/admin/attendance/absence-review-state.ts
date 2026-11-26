import type { AdminAbsencePage, AdminAbsenceDetail, AbsenceDecisionReceipt, AbsenceRequestState, DecideAbsenceRequest } from "@shared/attendance";
import { AttendanceFailure } from "./attendance-client";
import { createAbsenceReviewClient, type AbsenceReviewClient } from "./absence-review-client";
type Packet = Readonly<{ requestId: string; attendanceId: string; input: DecideAbsenceRequest }>;
/** Account-local Admin medical review memory; no persistence of medical text, notes, image bytes or write intents. */
export type AbsenceReviewView = Readonly<{
  state: AbsenceRequestState; page: AdminAbsencePage | null; selectedId: string | null; detail: AdminAbsenceDetail | null; image: Blob | null;
  note: string; choice: "ApproveMedical" | "Reject" | null; busy: string | null; error: string | null; notice: string | null; retryAt: number;
  review: Packet | null; pending: Packet | null; receipt: AbsenceDecisionReceipt | null; denied: boolean; stale: boolean;
}>;
/**
 * Create version-bound medical review/recovery state with injectable transport/clock/UUID factory.
 * @param client Fixed authorized adapter. @param operationId Original-intent UUID factory. @param now Cooldown clock.
 * @returns Observable account lifecycle, explicit reads/image/review/confirm/original-operation recovery.
 * @remarks Every privileged action verifies current Admin identity first. No polling, replay or inferred medical qualification.
 */
export function createAbsenceReviewState(client: AbsenceReviewClient = createAbsenceReviewClient(), operationId = () => globalThis.crypto.randomUUID() as string, now = Date.now) {
  const initial = (): AbsenceReviewView => ({ state: "Pending", page: null, selectedId: null, detail: null, image: null, note: "", choice: null,
    busy: null, error: null, notice: null, retryAt: 0, review: null, pending: null, receipt: null, denied: false, stale: false });
  let state = initial(); let account: string | null = null; let generation = 0, pending: Promise<void> | null = null;
  const listeners = new Set<() => void>(); const publish = (patch: Partial<AbsenceReviewView>) => { state = { ...state, ...patch }; listeners.forEach(fn => fn()); };
  const dirty = () => !!state.note.trim() || state.choice !== null || !!state.review || !!state.pending;
  function fail(e: unknown) {
    const error = e instanceof AttendanceFailure ? e : new AttendanceFailure(0, "Could not complete the request. Your note is kept.");
    if (error.status === 401 || error.status === 403) { publish({ ...initial(), denied: true, error: "Your Admin session changed. Reload before continuing." }); return; }
    publish({ error: error.message, stale: !!state.detail || !!state.page, retryAt: error.status === 429 ? now() + (error.retryAfterSeconds || 60) * 1000 : state.retryAt });
  }
  function run(label: string, work: (valid: () => boolean) => Promise<void>): Promise<void> {
    if (!account || state.denied || state.retryAt > now()) return Promise.resolve(); if (pending) return pending;
    const actor = account, stamp = generation; const valid = () => stamp === generation && account === actor;
    publish({ busy: label, error: null });
    pending = Promise.resolve().then(async () => {
      if (!valid()) return;
      try { const current = await client.identity(); if (!valid()) return; if (current !== actor) throw new AttendanceFailure(403, "Admin account changed."); await work(valid); }
      catch (e) { if (valid()) fail(e); }
      finally { if (valid()) { pending = null; publish({ busy: null }); } }
    }); return pending;
  }
  async function finish(receipt: AbsenceDecisionReceipt, packet: Packet, valid: () => boolean) {
    if (receipt.attendanceId !== packet.attendanceId) throw new AttendanceFailure(502, "The original decision could not be verified. Check its result before another change.");
    publish({ receipt, pending: null, review: null, note: "", choice: null, detail: null, image: null, notice: "Decision saved. The current package balance was not refunded.", stale: false });
    const [page, detail] = await Promise.allSettled([client.list(state.state, null, true), client.detail(packet.requestId, null, true)]);
    if (!valid()) return;
    for (const value of [page, detail]) if (value.status === "rejected" && value.reason instanceof AttendanceFailure && [401, 403].includes(value.reason.status)) throw value.reason;
    publish({ page: page.status === "fulfilled" ? page.value : null, detail: detail.status === "fulfilled" ? detail.value : null,
      notice: page.status === "rejected" || detail.status === "rejected" ? "Decision saved, but current records could not reload. Refresh to see the latest state." : state.notice });
  }
  function send(packet: Packet) { return run("Saving medical decision…", async valid => {
    publish({ pending: packet, review: null });
    try { const receipt = await client.decide(packet.requestId, packet.input); if (valid()) await finish(receipt, packet, valid); }
    catch (e) { if (valid() && e instanceof AttendanceFailure && e.status >= 400 && e.status < 500 && e.status !== 429) publish({ pending: null, stale: true }); throw e; }
  }); }
  return {
    getSnapshot: () => state, subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; }, isDirty: dirty,
    setAccount: (value: string | null) => { if (value !== account) { account = value; generation++; pending = null; publish(initial()); } },
    verifyIdentity: () => run("Checking Admin session…", async () => undefined),
    note: (value: string) => { if (!pending && !state.pending && !state.review && !state.denied && value.length <= 300) publish({ note: value, receipt: null }); },
    choice: (value: "ApproveMedical" | "Reject") => { if (!pending && !state.pending && !state.review && !state.denied) publish({ choice: value, receipt: null }); },
    discard: () => { if (!pending && !state.pending) publish({ note: "", choice: null, review: null, error: null }); },
    load: (filter: AbsenceRequestState = state.state, more = false, interactive = true) => {
      if (dirty()) { publish({ error: "Save, discard or reconcile the current decision before changing the queue." }); return Promise.resolve(); }
      return run("Loading explanations…", async valid => {
        const previous = state.page, cursor = more ? previous?.nextCursor ?? null : null; if (more && !cursor) return;
        if (filter !== state.state) publish({ state: filter, page: null, detail: null, image: null, selectedId: null, receipt: null });
        const page = await client.list(filter, cursor, interactive); if (!valid()) return;
        if (more && previous && (page.nextCursor === cursor || page.items.some(row => previous.items.some(old => old.id === row.id)))) throw new AttendanceFailure(409, "The queue changed. Refresh the queue.");
        publish({ page: more && previous ? { ...page, items: [...previous.items, ...page.items] } : page, stale: !!state.detail && state.stale });
      });
    },
    select: (requestId: string, more = false) => {
      if (dirty()) { publish({ error: "Save, discard or reconcile the current decision before loading another record." }); return Promise.resolve(); }
      return run("Loading selected explanation…", async valid => {
        const before = state.detail, cursor = more ? before?.nextCursor ?? null : null; if (more && !cursor) return;
        publish({ selectedId: requestId, image: null, ...(more ? {} : { detail: null, receipt: null }) });
        const detail = await client.detail(requestId, cursor, true); if (!valid()) return;
        if (more && before && (detail.nextCursor === cursor || detail.history.some(row => before.history.some(old => old.id === row.id)) ||
          (before.history.at(-1) && detail.history[0] && detail.history[0].version >= before.history.at(-1)!.version))) throw new AttendanceFailure(409, "Explanation history changed. Reload the selected request.");
        publish({ detail: more && before ? { ...detail, history: [...before.history, ...detail.history] } : detail, stale: false });
      });
    },
    image: () => run("Loading private supporting image…", async valid => {
      const evidenceId = state.detail?.request.evidence?.id; if (!evidenceId || state.pending) return;
      const image = await client.image(evidenceId); if (valid()) publish({ image });
    }),
    review: () => {
      const d = state.detail;
      if (pending || state.pending || state.denied || state.stale || state.retryAt > now() || !d?.canDecide) return;
      if (!state.choice || !state.note.trim()) { publish({ error: "Choose a decision and enter a note of 1–300 characters." }); return; }
      publish({ error: null, review: { requestId: d.summary.id, attendanceId: d.summary.attendanceId, input: { operationId: operationId(), expectedRequestVersion: d.request.version,
        expectedAttendanceVersion: d.summary.attendanceVersion, decision: state.choice, reason: state.note.trim(), confirmed: true } } });
    },
    cancelReview: () => { if (!pending && !state.pending) publish({ review: null }); },
    confirm: () => state.review ? send(state.review) : Promise.resolve(),
    retryOriginal: () => state.pending ? send(state.pending) : Promise.resolve(),
    recover: () => run("Checking original decision…", async valid => { const packet = state.pending; if (!packet) return;
      const receipt = await client.operation(packet.requestId, packet.input); if (valid()) await finish(receipt, packet, valid);
    }),
  };
}
