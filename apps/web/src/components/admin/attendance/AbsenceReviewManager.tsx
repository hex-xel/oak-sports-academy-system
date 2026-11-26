"use client";

import { AdminProgress } from "../AdminProgress";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { createAbsenceReviewState } from "./absence-review-state";
import "./attendance.css";

const date = (value: string) => new Date(value).toLocaleString("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short", hour12: true });
/**
 * Render private Admin absence review, explicit decisions and original-save recovery.
 * @param userId Verified Admin identity; changing it clears account-local state.
 * @returns Responsive queue, private details and confirmation/recovery controls.
 * @remarks No medical text/image/intent persists. Transport failures become safe state feedback; backend authorization remains authoritative.
 */
export function AbsenceReviewManager({ userId }: { userId: string }): React.JSX.Element {
  const controller = useMemo(() => createAbsenceReviewState(), [userId]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const dialog = useRef<HTMLDialogElement>(null); const back = useRef<HTMLButtonElement>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null); const [online, setOnline] = useState(true); const [clock, setClock] = useState(0);
  useEffect(() => { controller.setAccount(userId); void controller.load("Pending", false, false); return () => controller.setAccount(null); }, [controller, userId]);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine); update();
    const verify = () => { if (document.visibilityState === "visible") void controller.verifyIdentity(); };
    const leave = (event: BeforeUnloadEvent) => { if (controller.isDirty()) event.preventDefault(); };
    const navigate = (event: MouseEvent) => { if (controller.isDirty() && event.target instanceof Element && event.target.closest("a[href]")) { event.preventDefault(); window.alert("Save, discard or reconcile the current decision before leaving."); } };
    window.addEventListener("online", update); window.addEventListener("offline", update); window.addEventListener("beforeunload", leave); document.addEventListener("visibilitychange", verify); document.addEventListener("click", navigate, true);
    return () => { window.removeEventListener("online", update); window.removeEventListener("offline", update); window.removeEventListener("beforeunload", leave); document.removeEventListener("visibilitychange", verify); document.removeEventListener("click", navigate, true); };
  }, [controller]);
  useEffect(() => { if (!state.image) { setImageUrl(null); return; } const url = URL.createObjectURL(state.image); setImageUrl(url); return () => URL.revokeObjectURL(url); }, [state.image]);
  useEffect(() => { if (state.review && !dialog.current?.open) { dialog.current?.showModal(); back.current?.focus(); } else if (!state.review && dialog.current?.open) dialog.current.close(); }, [state.review]);
  useEffect(() => { if (!state.retryAt) return; setClock(Date.now()); const timer = window.setInterval(() => setClock(Date.now()), 1000); return () => window.clearInterval(timer); }, [state.retryAt]);
  const locked = !!state.busy || state.denied || !online || state.retryAt > clock;
  const d = state.detail;
  return <section className="attendance-manager absence-review-manager">
    <header className="attendance-header"><div><h1>Attendance</h1><p>Read Student absence reasons and optional private supporting images.</p></div></header>
    <nav className="attendance-tabs" aria-label="Attendance sections"><Link className="attendance-link-button" href="/attendance">Session attendance</Link><button type="button" aria-current="page">Absence reasons</button></nav>
    {!online && <p className="notice warning" role="status">You are offline. Your note is kept; reconnect before saving.</p>}
    <AdminProgress label={!state.review ? state.busy ?? "" : ""} />{state.error && <p role="alert" className="notice error">{state.error}</p>}{state.notice && <p className="notice info" role="status">{state.notice}</p>}
    {state.retryAt > clock && <p role="status">Please wait {Math.ceil((state.retryAt - clock) / 1000)} seconds before retrying.</p>}
    {state.denied && <Link href="/login">Sign in again</Link>}
    <div className="attendance-columns"><section className="card"><h2>Absence reasons</h2>
      <div className="attendance-actions">{(["Pending", "Approved", "Rejected"] as const).map(filter => <button type="button" key={filter} className="absence-status-filter" data-status={filter} disabled={locked || !!state.pending} aria-pressed={state.state === filter} onClick={() => void controller.load(filter)}>{filter}</button>)}<button type="button" className="secondary" disabled={locked || !!state.pending} onClick={() => void controller.load()}>Refresh queue</button></div>
      {state.page && !state.page.items.length && <p>No {state.state.toLowerCase()} absence reasons.</p>}
      <ul className="absence-review-list">{state.page?.items.map(row => <li key={row.id}><button type="button" className="secondary" disabled={locked || !!state.pending} aria-pressed={state.selectedId === row.id} onClick={() => void controller.select(row.id)}><strong>{row.studentName}</strong><span>{date(row.startsAt)} · {row.coachName}</span><span>{row.state}</span></button></li>)}</ul>
      {state.page?.nextCursor && <button type="button" disabled={locked || !!state.pending} onClick={() => void controller.load(state.state, true)}>Load more absence reasons</button>}
    </section><section className="card"><header className="attendance-roster-heading"><h2>Selected absence reason</h2>
      {state.selectedId && <button type="button" className="secondary" disabled={locked || !!state.pending} onClick={() => void controller.select(state.selectedId!)}>Refresh absence reason</button>}</header>
      {!d && <p>{state.selectedId ? "Load the selected record to review its current details." : "Select an absence reason from the queue."}</p>}
      {d && <><h3>{d.summary.studentName}</h3><p>{date(d.summary.startsAt)} · {d.summary.coachName}</p><p>Status: {d.request.state}{d.summary.superseded ? " · Superseded" : ""}</p>
        <p className="absence-review-text">{d.request.explanation}</p>
        {d.request.evidence ? <><div className="attendance-actions"><button type="button" className="secondary" disabled={locked || !!state.pending} onClick={() => void controller.image()}>View supporting image</button></div>{imageUrl && <img className="absence-review-image" src={imageUrl} alt="Private supporting image submitted for this absence" />}</> : <p>No supporting image submitted. Images are optional.</p>}
        {d.request.decision && <p className="absence-review-text">Admin note: {d.request.decision.reason}</p>}
        <p>Attendance package: {d.balance.usedSessions} used · {d.balance.remainingSessions} remaining · {d.balance.unconsumedReservations} reserved.</p><p>Medical credit for this class: {d.medicalCreditState ?? "None"}.</p>
        <div className="attendance-credit">{d.medicalCreditState === "Redeemed" ? "This class already contributed a session to a confirmed renewal. Approval records the absence reason and earns no additional credit." : "Medical approval keeps attendance Absent and does not refund the current package. It earns one credit for a future confirmed renewal."}</div>
        {d.canDecide && <><label htmlFor="absence-decision">Decision</label><select id="absence-decision" value={state.choice ?? ""} disabled={locked || !!state.pending || !!state.review} onChange={event => { if (event.target.value === "ApproveMedical" || event.target.value === "Reject") controller.choice(event.target.value); }}><option value="" disabled>Choose a decision</option><option value="ApproveMedical">Approve medical absence</option><option value="Reject">Reject absence reason</option></select>
          <label htmlFor="absence-note">Admin note (required)</label><textarea id="absence-note" maxLength={300} value={state.note} disabled={locked || !!state.pending || !!state.review} onChange={event => controller.note(event.target.value)} /><p>{state.note.length}/300 characters</p>
          <p>You’ll confirm your decision and note before it is saved.</p>
          <div className="attendance-actions"><button type="button" disabled={locked || state.stale || !!state.pending} onClick={() => controller.review()}>{state.choice === "ApproveMedical" ? "Approve medical absence" : state.choice === "Reject" ? "Reject absence reason" : "Continue to confirmation"}</button><button type="button" className="secondary" disabled={!!state.busy || !!state.pending} onClick={() => controller.discard()}>Discard note</button></div></>}
        {!d.canDecide && <p>This request cannot receive another decision. Refresh for current details.</p>}
        <section className="absence-review-history" aria-label="Absence reason history"><h3>Absence reason history</h3>{d.history.map(item => <details key={item.id}><summary>Version {item.version} · {item.state} · {date(item.createdAt)}</summary><p className="absence-review-text">{item.explanation}</p>{item.decision && <p className="absence-review-text">Admin note: {item.decision.reason}</p>}</details>)}
        {d.nextCursor && <button type="button" className="secondary" disabled={locked || !!state.pending} onClick={() => void controller.select(d.summary.id, true)}>Load earlier versions</button>}
        </section>
      </>}
      {state.pending && <div className="notice warning" role="status"><p>The result is not confirmed. Keep this original decision until it is reconciled.</p><div className="attendance-actions"><button type="button" disabled={locked} onClick={() => void controller.recover()}>Check original decision</button><button type="button" className="secondary" disabled={locked} onClick={() => void controller.retryOriginal()}>Retry original decision</button></div></div>}
      {state.receipt && <p role="status">Original acknowledgement: {state.receipt.state} at {date(state.receipt.decidedAt)}. Current details above may reflect later corrections.</p>}
    </section></div>
    <dialog ref={dialog} aria-labelledby="absence-review-title" onCancel={event => { event.preventDefault(); if (!state.busy) controller.cancelReview(); }}><h2 id="absence-review-title">Confirm {state.review?.input.decision === "ApproveMedical" ? "medical approval" : "rejection"}</h2><AdminProgress label={state.busy ?? ""} /><p>Student: {d?.summary.studentName}</p><p className="absence-review-text">{state.review?.input.reason}</p><p>{state.review?.input.decision === "ApproveMedical" ? d?.medicalCreditState === "Redeemed" ? "Approve this absence reason without another credit. The session already granted to the renewed package is preserved." : "Earn one future-renewal credit. Attendance stays Absent; the current package is not refunded." : "No medical credit will be earned. The Student can read your note and submit a new absence reason."}</p><div className="attendance-actions"><button ref={back} type="button" className="secondary" disabled={!!state.busy} onClick={() => controller.cancelReview()}>Go back</button><button type="button" disabled={locked} onClick={() => void controller.confirm()}>Confirm {state.review?.input.decision === "ApproveMedical" ? "medical approval" : "rejection"}</button></div></dialog>
  </section>;
}
