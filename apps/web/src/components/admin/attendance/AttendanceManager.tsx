"use client";

import { AdminProgress } from "../AdminProgress";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import type { AttendanceMark } from "@shared/attendance";
import { attendanceDateValid, attendanceTime, attendanceTitle, attendanceToday } from "./attendance-client";
import { createAttendanceState } from "./attendance-state";
import "./attendance.css";

/**
 * Render the approved real-data Admin Attendance roster/review flow in the existing crest-branded shell.
 * @param userId Server-verified Admin identity; changing it recreates and clears page-local memory.
 * @param initialDate Server-rendered Manila day for stable hydration.
 * @returns Accessible day/class/roster, reviewed delta/correction dialog and locked original-save recovery.
 * @remarks Backend remains authoritative. No polling, bulk default marks, private persistence,
 * credit redemption or notifications editing is introduced. Absence review has a separate page.
 */
export function AttendanceManager({ userId, initialDate }: { userId: string; initialDate: string }): React.JSX.Element {
  const controller = useMemo(() => createAttendanceState(initialDate), [userId, initialDate]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const [date, setDate] = useState(initialDate); const [offline, setOffline] = useState(false); const [now, setNow] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null); const back = useRef<HTMLButtonElement>(null); const reviewButton = useRef<HTMLButtonElement>(null);
  const errorNode = useRef<HTMLDivElement>(null); const noticeNode = useRef<HTMLDivElement>(null); const focusedReceipt = useRef<string | null>(null);
  const dirty = controller.isDirty(); const busy = state.listBusy || state.detailBusy || state.saving || state.recovering;
  const seconds = now ? Math.max(0, Math.ceil((state.retryAt - now) / 1000)) : 0;
  const locked = busy || !!state.pending || !!state.review || state.identityStale || state.checkingIdentity || seconds > 0 || offline;
  const selected = state.detail?.session ?? state.page?.items.find(row => row.id === state.selectedId) ?? null;
  useEffect(() => {
    controller.setAccount(userId); void controller.loadDay(initialDate);
    return () => controller.setAccount(null);
  }, [controller, userId, initialDate]);
  useEffect(() => {
    const connection = () => setOffline(!navigator.onLine);
    const verify = () => { if (document.visibilityState === "visible" && navigator.onLine) void controller.verifyIdentity(); };
    const beforeLeave = (event: BeforeUnloadEvent) => {
      if (controller.isDirty() || controller.getSnapshot().pending) { event.preventDefault(); event.returnValue = ""; }
    };
    const beforeNavigate = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!(link instanceof HTMLAnchorElement) || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || link.target === "_blank") return;
      const target = new URL(link.href, window.location.href);
      if (target.origin === window.location.origin && target.pathname === window.location.pathname && target.search === window.location.search) return;
      if (!controller.guardNavigation()) { event.preventDefault(); event.stopPropagation(); }
    };
    document.addEventListener("click", beforeNavigate, true);
    connection(); window.addEventListener("online", connection); window.addEventListener("offline", connection);
    window.addEventListener("focus", verify); document.addEventListener("visibilitychange", verify); window.addEventListener("beforeunload", beforeLeave);
    return () => { window.removeEventListener("online", connection); window.removeEventListener("offline", connection);
      window.removeEventListener("focus", verify); document.removeEventListener("visibilitychange", verify); window.removeEventListener("beforeunload", beforeLeave);
      document.removeEventListener("click", beforeNavigate, true); };
  }, [controller]);
  useEffect(() => {
    setNow(Date.now());
    if (state.retryAt <= Date.now()) return;
    const timer = setInterval(() => { const value = Date.now(); setNow(value); if (value >= state.retryAt) clearInterval(timer); }, 1000);
    return () => clearInterval(timer);
  }, [state.retryAt]);
  useEffect(() => {
    const node = dialog.current;
    if (state.review && node && !node.open) { node.showModal(); back.current?.focus(); }
    else if (!state.review && node?.open) node.close();
  }, [state.review]);
  useEffect(() => {
    if (!state.error) return;
    const missing = !state.pending && state.errorScope === "save" ? state.detail?.roster.find(row => {
      const choice = state.choices[row.assignmentId]; return choice && choice.mark !== row.mark && row.attendanceVersion > 0 && !choice.reason.trim();
    }) : null;
    if (missing) document.getElementById(`reason-${missing.assignmentId}`)?.focus(); else errorNode.current?.focus();
  }, [state.error, state.errorScope, state.detail, state.choices, state.pending]);
  useEffect(() => {
    if (state.lastReceipt && !state.detailBusy && focusedReceipt.current !== state.lastReceipt.operationId) {
      focusedReceipt.current = state.lastReceipt.operationId; noticeNode.current?.focus();
    }
  }, [state.lastReceipt, state.detailBusy]);

  if (state.denied !== null) return <section className="attendance-manager"><h1>Attendance</h1><div className="notice error" role="alert">
    <h2>{state.denied === 401 ? "Your session has ended" : "Admin session changed"}</h2><p>{state.error}</p>
    <div className="attendance-actions"><Link className="attendance-link-button" href="/login">Sign in</Link>
      <button type="button" className="secondary" onClick={() => window.location.reload()}>Reload Admin session</button></div>
  </div></section>;
  if (state.identityStale || state.checkingIdentity) return <section className="attendance-manager"><h1>Attendance</h1>
    <div className="card" role="status" aria-busy={state.checkingIdentity}><h2>Verifying Admin session</h2>
      <p>{state.checkingIdentity ? "Checking your current session before showing attendance records…" : "Verify your session to continue. Your current page has been kept private."}</p>
      {state.error && <p role="alert">{state.error}</p>}
      <button type="button" disabled={state.checkingIdentity || offline || seconds > 0} onClick={() => void controller.verifyIdentity()}>
        {seconds > 0 ? `Retry in ${seconds}s` : "Verify session"}</button></div></section>;

  return <section className="attendance-manager" aria-label="Admin attendance">
    <header className="attendance-header"><div><h1>Attendance</h1><p>Record attendance from the class start time. Check balance changes before saving.</p></div>
      <span className="attendance-badge">Asia/Manila · UTC+08:00</span></header>
    <div className="attendance-tabs" aria-label="Attendance sections"><button type="button" aria-pressed="true">Session attendance</button>
      <Link className="attendance-link-button" href="/attendance/reasons">Absence reasons</Link></div>
    {offline && <div className="attendance-warning" role="status">You’re offline. Your choices are kept; reconnect, then explicitly retry.</div>}
    {state.error && <div ref={errorNode} tabIndex={-1} className="notice error" role="alert"><strong>{state.pending ? "Save result needs checking" : "Attendance needs attention"}</strong><p>{state.error}</p>
      {seconds > 0 && <p>Retry available in {seconds}s. No request will be sent automatically.</p>}
      {!state.pending && state.errorScope === "list" && <button type="button" className="secondary" disabled={locked} onClick={() => void controller.loadDay(state.date, false, true)}>Reload classes</button>}
      {!state.pending && state.selectedId && state.errorScope === "detail" && <button type="button" className="secondary" disabled={locked} onClick={() => void controller.select(state.selectedId!, true, true)}>Reload roster</button>}
    </div>}
    {state.notice && <div ref={noticeNode} tabIndex={-1} className="attendance-warning" role="status" aria-live="polite">{state.notice}</div>}
    <AdminProgress label={state.saving ? "Saving attendance…" : state.recovering ? "Checking original save…" : state.listBusy ? "Loading classes…" : ""} />
    {state.pending && <section className="card attendance-recovery" aria-busy={state.saving || state.recovering} aria-labelledby="save-status">
      <h2 id="save-status">{state.saving ? "Saving attendance…" : state.recovering ? "Checking original save…" : "Check the original save"}</h2>
      <p>Your reviewed batch is locked until its result is known. Checking does not submit another batch.</p>
      <p className="attendance-reference">Save reference: <code>{state.pending.request.operationId}</code></p>
      <div className="attendance-actions"><button type="button" disabled={busy || offline || seconds > 0} onClick={() => void controller.checkOriginal()}>Check save result</button>
        {state.canRetryOriginal && <button type="button" className="secondary" disabled={busy || offline || seconds > 0} onClick={() => void controller.retryOriginal()}>Retry original save</button>}</div>
    </section>}
    <section className="card" aria-labelledby="select-class"><h2 id="select-class">Choose a class</h2>
      <form className="attendance-toolbar" onSubmit={event => { event.preventDefault(); void controller.loadDay(date, false, true); }}>
        <label>Manila date<input type="date" min="1900-01-01" max="9998-12-31" value={date} disabled={locked || dirty} onChange={event => setDate(event.target.value)} /></label>
        <button type="submit" disabled={locked || dirty || !attendanceDateValid(date)}>{state.listBusy ? "Loading…" : "Load day"}</button>
        <button type="button" className="secondary" disabled={locked || dirty} onClick={() => { const today = attendanceToday(); setDate(today); void controller.loadDay(today, false, true); }}>Today</button>
      </form>
      {state.listBusy && <p role="status" aria-live="polite">Loading published classes…</p>}
      {!state.page && !state.listBusy && !state.error && <p role="status">Loading attendance records…</p>}
      {state.page?.items.length === 0 && <div className="attendance-empty"><h3>No published classes on this date</h3><p>Select another day to view its classes.</p></div>}
      {!!state.page?.items.length && <label>Class (Manila time)<select value={state.selectedId ?? ""} disabled={locked || dirty} onChange={event => { if (event.target.value) void controller.select(event.target.value); }}>
        <option value="" disabled>Select a published class</option>{state.page.items.map(row => <option key={row.id} value={row.id}>{attendanceTime(row)} · {attendanceTitle(row)} · {row.coachName}{row.canMark ? "" : " · Not started"}</option>)}
      </select></label>}
      {state.page?.nextCursor && <button type="button" className="secondary" disabled={locked || dirty} onClick={() => void controller.loadDay(state.date, true, true)}>Load more classes</button>}
      {dirty && <p className="attendance-muted">You have unsaved choices. Review/save or discard them before switching dates or classes.</p>}
    </section>
    {selected && <div className="attendance-columns"><div>
      <AdminProgress label={state.detailBusy ? "Loading current roster and package balances…" : ""} />
      {!state.detail && !state.detailBusy && <section className="card attendance-empty"><h2>{selected.canMark ? "Load the current roster" : "Class hasn’t started yet"}</h2>
        <p>Attendance opens at the scheduled start time. Each Student’s mark must be selected explicitly.</p>
        <button type="button" disabled={locked} onClick={() => void controller.select(selected.id, true, true)}>Reload class availability</button></section>}
      {state.detail && <section className="card" aria-labelledby="roster-title" aria-busy={state.detailBusy}><div className="attendance-roster-heading"><div><h2 id="roster-title">Student roster</h2>
        <p className="attendance-muted">Choose each mark explicitly. Unchanged rows won’t be submitted.</p></div>
        <button type="button" className="secondary" disabled={locked} onClick={() => void controller.select(selected.id, true, true)}>Reload roster</button></div>
        {state.stale && <p className="attendance-warning" role="status">These are the last loaded records. Reload the roster before another change.</p>}
        {state.detail.roster.length === 0 && <div className="attendance-empty">No published Students are assigned to this class.</div>}
        {state.detail.roster.map(row => {
          const choice = state.choices[row.assignmentId]; const chosen = choice?.mark ?? row.mark; const changed = chosen !== row.mark;
          const needsReason = changed && row.attendanceVersion > 0; const invalid = needsReason && !choice?.reason.trim() && state.errorScope === "save";
          return <article className="attendance-student" key={row.assignmentId}><div><h3>{row.studentName}</h3><p>Saved: <span className={`attendance-badge ${row.mark.toLowerCase()}`}>{row.mark}</span></p>
            <p>{row.balance.usedSessions} used · {row.balance.remainingSessions} remaining</p><p className="attendance-muted">{row.balance.unconsumedReservations} unconsumed reservations</p>
            {row.medicalCreditState === "Available" && <p className="attendance-credit">One approved medical credit is reserved for a future renewal.</p>}
            {row.medicalCreditState === "Void" && <p className="attendance-muted">Previous medical credit is void.</p>}
            {row.medicalCreditState === "Redeemed" && <p className="attendance-muted">Medical credit used in a confirmed renewal. Corrections preserve the granted session; this class cannot earn another credit.</p>}</div>
            <label>Mark attendance for {row.studentName}<select value={chosen} disabled={locked || state.stale} onChange={event => controller.edit(row.assignmentId, event.target.value as AttendanceMark)}>
              <option value="Unmarked">Unmarked</option><option value="Present">Present</option><option value="Absent">Absent</option></select></label>
            {needsReason && <label className="attendance-reason" htmlFor={`reason-${row.assignmentId}`}>Correction reason (required)
              <textarea id={`reason-${row.assignmentId}`} maxLength={300} value={choice?.reason ?? ""} disabled={locked || state.stale} aria-invalid={invalid} aria-describedby={`reason-help-${row.assignmentId}`}
                onChange={event => controller.edit(row.assignmentId, chosen, event.target.value)} />
              <small id={`reason-help-${row.assignmentId}`}>{invalid ? "Enter a reason before reviewing. " : ""}{choice?.reason.length ?? 0} / 300 characters</small></label>}
          </article>;
        })}
         <div className="attendance-actions"><button ref={reviewButton} type="button" disabled={locked || state.stale || !dirty} onClick={() => controller.review()}>Save attendance changes</button>
          {dirty && <button type="button" className="secondary" disabled={locked} onClick={() => controller.discard()}>Discard choices</button>}</div>
      </section>}
    </div><aside><section className="card attendance-summary"><h2>Saved attendance</h2><p>{attendanceTitle(selected)}</p><p>{state.date} · {attendanceTime(selected)}</p>
      <dl><dt>Coach</dt><dd>{selected.coachName}</dd><dt>Training area</dt><dd>{selected.areaName}</dd><dt>Present</dt><dd>{selected.counts.present}</dd>
        <dt>Absent</dt><dd>{selected.counts.absent}</dd><dt>Unmarked</dt><dd>{selected.counts.unmarked}</dd></dl></section>
      <section className="card"><h2>How balances work</h2><p>Present and Absent each consume one session, replacing that class’s reservation.</p>
        <p>Present ↔ Absent uses no extra session. Resetting to Unmarked reverses that use and restores its reservation.</p>
        <p>Approved medical credit waits for a future confirmed renewal. It does not refund this package.</p></section>
      {state.lastReceipt && <section className="card"><h2>Last confirmed save</h2><p>{state.lastReceipt.changes.length} attendance {state.lastReceipt.changes.length === 1 ? "change" : "changes"} saved.</p>
        <p className="attendance-muted">This is the original save result; the roster shows current records after refresh.</p></section>}
    </aside></div>}
    <dialog ref={dialog} aria-labelledby="attendance-review-title" aria-describedby="attendance-review-description"
      onCancel={event => { event.preventDefault(); controller.cancelReview(); }} onClose={() => { controller.cancelReview(); reviewButton.current?.focus(); }}>
      <h2 id="attendance-review-title">Confirm attendance changes</h2><p id="attendance-review-description">Only these explicit changes will be saved. The academy checks current records again before committing.</p>
      {state.review?.rows.map(row => <div className="attendance-review-row" key={row.assignmentId}><h3>{row.studentName}</h3><p><strong>{row.before} → {row.after}</strong></p>
        <p>Session use: {row.delta > 0 ? "+1" : row.delta < 0 ? "−1" : "no additional use"}</p>
        <p>Expected used: {row.usedBefore} → {row.usedAfter} · Remaining: {row.remainingBefore} → {row.remainingAfter}</p>
        <p>Expected unconsumed reservations: {row.reservedAfter}</p>
        {row.voidCredit && <p className="attendance-warning">This correction voids the unused future-renewal medical credit. Its history is retained.</p>}
        {state.review?.request.changes.find(item => item.assignmentId === row.assignmentId)?.correctionReason && <p>Reason: {state.review.request.changes.find(item => item.assignmentId === row.assignmentId)!.correctionReason}</p>}
      </div>)}
      <div className="attendance-actions"><button ref={back} type="button" className="secondary" onClick={() => controller.cancelReview()}>Go back</button>
        <button type="button" disabled={busy || offline || seconds > 0} onClick={() => void controller.confirm()}>Confirm attendance</button></div>
    </dialog>
  </section>;
}
