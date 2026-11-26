"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { adminFetch } from "../../lib/admin-fetch";
import {trialSlotNextWeek} from "./trial-slot-policy";
import { checkAssessmentConflicts } from "./schedule/assessment-conflicts";

type Slot = { locked:boolean; id: string; version: number; startsAt: string; endsAt: string; capacity: number; remaining: number; active: boolean; changeEmails?: { sent: number; pending: number } };
type Save = { id: string; operationId: string; version: number; startsAt: string; endsAt: string; capacity: number; active: boolean; affectedToken?: string; confirmed?: true };
type Preview = { token: string; version: number; startsAt: string; endsAt: string; applicants: { id: string; name: string; status: string }[] };

function localInput(iso: string): string { return new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(0, 16); }
function display(iso: string): string { return new Date(iso).toLocaleString("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short" }); }

/** Admin dated-slot editor with versioned saves, recoverable input and stable retry IDs. */
export function TrialSlotsManager() {
  const prefix = useId();
  const [slots, setSlots] = useState<Slot[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<Slot | null>(null);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [capacity, setCapacity] = useState("10");
  const [active, setActive] = useState(true);
  const pending = useRef<{ key: string; body: Save } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [review, setReview] = useState<Preview | null>(null);
  const busy = loading || saving;

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const response = await adminFetch("/api/admin/trial-slots");
      if (!response.ok) throw new Error();
      const data = await response.json() as { slots: Slot[] };
      setSlots(data.slots.map(slot=>({...slot,locked:slot.locked!==false})));
    } catch { setError("Could not load trial schedules. Refresh to retry."); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  function reset() {
    dialog.current?.close(); setReview(null);
    setEditing(null); setStart(""); setEnd(""); setCapacity("10"); setActive(true); pending.current = null;
  }

  async function save(confirmed = false) {
    if (saving) return;
    const move=editing?.locked ? trialSlotNextWeek(editing) : null;
    const startsAt = new Date(move?.startsAt??`${start}:00+08:00`);
    const endsAt = new Date(move?.endsAt??`${end}:00+08:00`);
    if (!Number.isFinite(startsAt.getTime()) || !Number.isFinite(endsAt.getTime()) || startsAt.getTime() <= Date.now() || endsAt <= startsAt) {
      setError("Choose a future start and an end after the start, in Manila time."); return;
    }
    const fields = { version: editing?.version ?? 0, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), capacity: Number(capacity), active };
    const key = JSON.stringify({ ...fields, id: editing?.id });
    if (pending.current?.key !== key) pending.current = { key, body: { ...fields, id: editing?.id ?? crypto.randomUUID(), operationId: crypto.randomUUID() } };
    setSaving(true); setError(null); setNotice(null);
    try {
      if (active || editing && editing.remaining < editing.capacity) await checkAssessmentConflicts(fields.startsAt, fields.endsAt, editing?.locked ? "trial-move" : "assessment");
      if (editing && !confirmed) {
        const previewResponse = await adminFetch(`/api/admin/trial-slots/${editing.id}/change-preview`);
        if (!previewResponse.ok) throw new Error("Could not review affected Students. Refresh and retry.");
        const preview = await previewResponse.json() as Preview;
        if (preview.version !== editing.version) throw new Error("This slot changed. Refresh schedules and reopen it before saving.");
        if (Number(capacity) < preview.applicants.length) throw new Error(`Capacity must cover the ${preview.applicants.length} current Students.`);
        if (preview.applicants.some(applicant => !["NEW", "FREE_TRIAL_SCHEDULED"].includes(applicant.status))) throw new Error("This slot has completed applications and cannot be changed.");
        pending.current.body = { ...pending.current.body, affectedToken: preview.token, confirmed: true };
        setReview(preview); dialog.current?.showModal();
        return;
      }
      const response = await adminFetch("/api/admin/trial-slots", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(pending.current.body),
      });
      if (!response.ok) {
        const problem = await response.json().catch(() => ({})) as { code?: string };
        setError(problem.code === "SCHEDULE_ASSESSMENT_CONFLICT" ? "The proposed time conflicts with another booking. The schedule has not moved." : response.status === 409 ? "This schedule or its Students changed, or the schedule is now locked. Cancel this review, refresh and review again." : "Could not confirm the save. Retry with the same values.");
        return;
      }
      reset(); setNotice("Trial schedule saved. Review the change-email status below."); await load();
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Could not confirm the save. Check your connection and retry with the same values."); }
    finally { setSaving(false); }
  }

  async function retryEmails(id: string) {
    if (busy) return;
    setSaving(true); setError(null); setNotice(null);
    try {
      const response = await adminFetch(`/api/admin/trial-slots/${id}/change-emails/retry`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      if (!response.ok) throw new Error("Could not confirm change-email status. Refresh before retrying.");
      setNotice("Change-email retry completed. Review the updated provider status."); await load();
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Could not retry emails."); }
    finally { setSaving(false); }
  }

  return <section className="card" aria-busy={busy}>
    <h2>Trial schedules</h2>
    <p className="muted">Create specific dated schedules in Manila time. Each accepts up to 10 Students, with no minimum.</p>
    {error && <p role="alert" className="notice error">{error}</p>}
    {notice && <p role="status" className="notice">{notice}</p>}
    <button type="button" className="secondary" disabled={busy} onClick={() => void load()}>{loading ? "Loading schedules…" : "Refresh schedules"}</button>
    {!loading && slots.length === 0 && <p>No upcoming trial schedules. Create one below.</p>}
    {slots.length > 0 && <div className="table-wrap" role="region" aria-label="Trial schedules; scroll horizontally on small screens" tabIndex={0}><table>
      <thead><tr><th>Start (Manila)</th><th>End (Manila)</th><th>Places</th><th>Status</th><th>Action</th></tr></thead>
      <tbody>{slots.map(slot => <tr key={slot.id}>
        <td>{display(slot.startsAt)}</td><td>{display(slot.endsAt)}</td><td>{slot.remaining} of {slot.capacity} available</td>
        <td>{slot.active ? slot.remaining ? "Open" : "Full" : "Closed"}</td>
        <td>{slot.locked && <p>Locked after registration submission. Ordinary edits are unavailable.</p>}{!!slot.changeEmails && <p>{slot.changeEmails.sent} change emails accepted; {slot.changeEmails.pending} pending/retryable.</p>}
          <div className="actions">{!!slot.changeEmails?.pending && <button type="button" className="secondary" disabled={busy} onClick={() => void retryEmails(slot.id)}>Retry change emails</button>}
          <button type="button" className="secondary" disabled={busy||(slot.locked&&slot.remaining===slot.capacity)} onClick={() => {
          const interval=slot.locked ? trialSlotNextWeek(slot) : slot;
          setEditing(slot); setStart(localInput(interval.startsAt)); setEnd(localInput(interval.endsAt)); setCapacity(String(slot.capacity)); setActive(slot.active); pending.current = null; setError(null); setNotice(null);
        }}>{slot.locked ? "Move to next week" : "Edit"}</button></div></td>
      </tr>)}</tbody>
    </table></div>}
    <h3>{editing?.locked ? "Move trial schedule to next week" : editing ? "Edit trial schedule" : "Create trial schedule"}</h3>
    <p className="muted">Submitted schedules are locked. Move to next week preserves the weekday, Manila time, duration, capacity and availability; review all affected Students before confirming.</p>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <div className="fields">
        <div><label htmlFor={`${prefix}-start`}>Start (Manila)</label><input id={`${prefix}-start`} type="datetime-local" required value={start} disabled={busy||!!editing?.locked} onChange={event => setStart(event.target.value)} /></div>
        <div><label htmlFor={`${prefix}-end`}>End (Manila)</label><input id={`${prefix}-end`} type="datetime-local" required value={end} disabled={busy||!!editing?.locked} onChange={event => setEnd(event.target.value)} /></div>
        <div><label htmlFor={`${prefix}-capacity`}>Maximum Students</label><input id={`${prefix}-capacity`} type="number" min={1} max={10} step={1} required value={capacity} disabled={busy||!!editing?.locked} onChange={event => setCapacity(event.target.value)} /></div>
        <div><label htmlFor={`${prefix}-active`}>Availability</label><select id={`${prefix}-active`} value={active ? "open" : "closed"} disabled={busy||!!editing?.locked} onChange={event => setActive(event.target.value === "open")}><option value="open">Open</option><option value="closed">Closed</option></select></div>
      </div>
      <div className="actions"><button type="submit" disabled={busy}>{saving ? "Processing…" : editing?.locked ? "Review next-week move" : editing ? "Review changes" : "Save schedule"}</button>
        <button type="button" className="secondary" disabled={busy} onClick={reset}>Clear / new schedule</button></div>
    </form>
    <dialog ref={dialog} aria-labelledby={`${prefix}-review`} onCancel={event => { if (saving) event.preventDefault(); }}>
      <h3 id={`${prefix}-review`}>{editing?.locked ? "Confirm move to next week" : "Confirm trial schedule changes"}</h3>
      {review && <>
        <p>Previous: {display(review.startsAt)} – {display(review.endsAt)}</p>
        <p>Proposed: {display(editing?.locked ? trialSlotNextWeek(editing).startsAt : `${start}:00+08:00`)} – {display(editing?.locked ? trialSlotNextWeek(editing).endsAt : `${end}:00+08:00`)} (Manila)</p>
        <p>Capacity: {capacity}. Availability: {active ? "Open" : "Closed to new Students"}.</p>
        <p>{review.applicants.length} current Students. Time changes email each affected Student. Automatically scheduled registrations need no further schedule confirmation; historical unconfirmed registrations retain their existing review path.</p>
        <ul>{review.applicants.map(applicant => <li key={applicant.id}>{applicant.name} · {applicant.status === "NEW" ? "Awaiting confirmation" : "Confirmed"}</li>)}</ul>
        {error && <p role="alert">{error}</p>}
        <div className="actions"><button type="button" disabled={saving} onClick={() => void save(true)}>{saving ? "Saving changes…" : editing?.locked ? "Move all Students to next week" : "Confirm changes"}</button>
          <button type="button" className="secondary" disabled={saving} onClick={() => { dialog.current?.close(); setReview(null); pending.current = null; }}>Cancel review</button></div>
      </>}
    </dialog>
  </section>;
}
