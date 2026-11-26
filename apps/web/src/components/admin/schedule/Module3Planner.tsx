"use client";

import { useEffect, useRef, useState } from "react";
import type { SchedulingBand, SchedulingResource } from "@oak/shared";
import { ScheduleFailure, formatManilaTime, manilaDate, manilaInstant, manilaTime, scheduleRequest, sessionInterval } from "./schedule-client";
import { TimeField } from "./TimeField";

type Member = { applicationId: string; studentId: string; studentName: string };
type Booking = { id: string; version: number; status: "DRAFT" | "PUBLISHED" | "CANCELLED"; startsAt: string; endsAt: string;
  ageBandId: string; areaId: string; coachName: string; areaName: string; capacity: number; roster: Member[]; cancellationReason: string | null };
type Candidate = Member & { studentName: string; reviewedAt: string };
type Page<T> = { items: T[]; nextCursor: string | null };
type Form = { date: string; time: string; endDate: string; endTime: string; ageBandId: string; areaId: string; capacity: string };
type Action = { path: string; body: Record<string, unknown>; label: string; target: string | null };
const blank = (date: string): Form => ({ date, time: "", endDate: date, endTime: "", ageBandId: "", areaId: "", capacity: "10" });

/** Admin evaluation planner; server rechecks eligibility, availability and conflicts on every versioned action.
 * @param props Current daily/weekly range and configured resources. onLock protects navigation during an unresolved write.
 * @returns Existing Schedule cards/fields with explicit review and original-operation retry; no private persistent cache.
 */
export function Module3Planner({ from, to, bands, areas, coachName, disabled, onLock, planRequest = 0 }: {
  from: string; to: string; bands: readonly SchedulingBand[]; areas: readonly SchedulingResource[];
  coachName: string | null; disabled: boolean; onLock: (locked: boolean) => void; planRequest?: number;
}): React.JSX.Element {
  const [rows, setRows] = useState<Booking[]>([]); const [cursor, setCursor] = useState<string | null>(null);
  const [people, setPeople] = useState<Candidate[]>([]); const [peopleCursor, setPeopleCursor] = useState<string | null>(null);
  const [editing, setEditing] = useState(false); const [record, setRecord] = useState<Booking | null>(null);
  const [form, setForm] = useState<Form>(() => blank(from)); const [selected, setSelected] = useState<string[]>([]);
  const [reason, setReason] = useState(""); const [error, setError] = useState(""); const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false); const [busy, setBusy] = useState(false); const [denied, setDenied] = useState(false);
  const [review, setReview] = useState<Action | null>(null); const [pending, setPending] = useState<Action | null>(null);
  const [retryAt, setRetryAt] = useState(0); const [now, setNow] = useState(Date.now()); const [offline, setOffline] = useState(false);
  const mounted = useRef(true); const generation = useRef(0); const reading = useRef(false); const writing = useRef(false);
  const pendingRef = useRef<Action | null>(null); const names = useRef(new Map<string, string>());
  const handledPlanRequest = useRef(0);
  const seconds = Math.max(0, Math.ceil((retryAt - now) / 1000));
  const locked = disabled || loading || busy || denied || offline || seconds > 0 || !!pending || !!review;
  function report(failure: unknown) {
    if (!mounted.current) return;
    setError(failure instanceof Error ? failure.message : "Could not load evaluations. Please retry.");
    if (failure instanceof ScheduleFailure) {
      if (failure.status === 429) setRetryAt(Date.now() + (failure.retryAfterSeconds ?? 60) * 1000);
      if (failure.status === 401 || failure.status === 403) { setDenied(true); setRows([]); setPeople([]); setSelected([]); names.current.clear(); setEditing(false); }
    }
  }
  async function load(next?: string, interactive = false) {
    if (reading.current || writing.current || pendingRef.current) return;
    reading.current = true; const current = generation.current; setLoading(true); setError("");
    try {
      const end = new Date(`${to}T00:00:00Z`); end.setUTCDate(end.getUTCDate() + 1);
      const query = new URLSearchParams({ from: manilaInstant(from, "00:00"), to: manilaInstant(end.toISOString().slice(0, 10), "00:00"),
        limit: "20", ...(next ? { cursor: next } : {}), ...(interactive ? { activity: "interactive" } : {}) });
      const page = await scheduleRequest<Page<Booking>>(`module-3/sessions?${query}`);
      if (!mounted.current || current !== generation.current) return;
      setRows(old => next ? [...new Map([...old, ...page.items].map(row => [row.id, row])).values()] : page.items); setCursor(page.nextCursor);
    } catch (failure) { if (current === generation.current) report(failure); }
    finally { if (current === generation.current) { reading.current = false; if (mounted.current) setLoading(false); } }
  }
  async function applicants(next?: string) {
    if (reading.current || writing.current) return;
    reading.current = true; const current = generation.current; setLoading(true); setError("");
    try {
      const page = await scheduleRequest<Page<Candidate>>(`module-3/candidates?${new URLSearchParams({ limit: "20", activity: "interactive", ...(next ? { cursor: next } : {}) })}`);
      if (!mounted.current || current !== generation.current) return;
      page.items.forEach(person => names.current.set(person.applicationId, person.studentName));
      setPeople(old => next ? [...new Map([...old, ...page.items].map(row => [row.applicationId, row])).values()] : page.items); setPeopleCursor(page.nextCursor);
    } catch (failure) { if (current === generation.current) report(failure); }
    finally { if (current === generation.current) { reading.current = false; if (mounted.current) setLoading(false); } }
  }
  useEffect(() => {
    mounted.current = true; const online = () => setOffline(!navigator.onLine); online();
    window.addEventListener("online", online); window.addEventListener("offline", online);
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    const warn = (event: BeforeUnloadEvent) => { if (pendingRef.current) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", warn);
    return () => { mounted.current = false; generation.current++; window.clearInterval(timer); window.removeEventListener("online", online); window.removeEventListener("offline", online); window.removeEventListener("beforeunload", warn); };
  }, []);
  useEffect(() => { generation.current++; setRows([]); setCursor(null); reading.current = false; void load(); }, [from, to]); // Range changes discard stale replies, not the editable form.
  useEffect(() => { onLock(busy || !!pending || !!review); }, [busy, pending, review, onLock]);
  function edit(row: Booking | null) {
    row?.roster.forEach(member => names.current.set(member.applicationId, member.studentName));
    setRecord(row); setEditing(true); setReason(""); setNotice(""); setError("");
    setForm(row ? { date: manilaDate(row.startsAt), time: manilaTime(row.startsAt), endDate: manilaDate(row.endsAt), endTime: manilaTime(row.endsAt),
      ageBandId: row.ageBandId, areaId: row.areaId, capacity: String(row.capacity) } : blank(from));
    setSelected(row?.roster.map(member => member.applicationId) ?? []); void applicants();
  }
  useEffect(() => {
    if (planRequest <= handledPlanRequest.current || locked || !coachName || !bands.length) return;
    handledPlanRequest.current = planRequest;
    // Reuse an open evaluation form so switching planners cannot discard safe input.
    if (!editing) edit(null);
    window.requestAnimationFrame(() => {
      const title = document.getElementById("module3-title");
      title?.scrollIntoView({block:"start"}); title?.focus();
    });
  }, [planRequest,locked,coachName,bands.length,editing]);
  function prepare(kind: "save" | "publish" | "cancel") {
    setError("");
    try {
      if ((kind === "cancel" || record?.status === "PUBLISHED") && !reason.trim()) throw new Error("Enter a reason for the affected Students.");
      const capacity = Number(form.capacity);
      if (kind !== "cancel" && (!Number.isInteger(capacity) || capacity < 3 || capacity > 10 || selected.length > capacity || !form.areaId || !form.ageBandId)) throw new Error("Choose an age group, area and capacity from 3 to 10, with a roster within capacity.");
      if ((kind === "publish" || (kind === "save" && record?.status === "PUBLISHED")) && selected.length < 3) throw new Error("Select at least 3 reviewed, eligible Students for a published evaluation.");
      const interval = kind === "cancel" ? null : sessionInterval(form.date, form.time, form.endDate, form.endTime);
      if (interval && Date.parse(interval.startsAt) <= Date.now()) throw new Error("Choose a future evaluation time.");
      const body = { operationId: crypto.randomUUID(), ...(record ? { expectedVersion: record.version } : {}),
        ...(interval ? { startsAt: interval.startsAt, endsAt: interval.endsAt, areaId: form.areaId, ageBandId: form.ageBandId, capacity, applicationIds: [...selected] } : {}),
        ...(reason.trim() ? { reason: reason.trim() } : {}), ...(kind !== "save" || record?.status === "PUBLISHED" ? { confirmed: true } : {}) };
      setReview({ path: record ? `module-3/sessions/${record.id}/${kind}` : "module-3/sessions", body, target: record?.id ?? null,
        label: kind === "cancel" ? "Cancel evaluation" : kind === "publish" ? "Publish evaluation" : record?.status === "PUBLISHED" ? "Save evaluation changes" : "Save evaluation draft" });
    } catch (failure) { report(failure); }
  }
  async function commit(action: Action) {
    if (writing.current || offline || seconds > 0) return;
    writing.current = true; pendingRef.current = action; setPending(action); setBusy(true); setReview(null); setError("");
    let committed = false;
    try {
      const receipt = await scheduleRequest<{ operationId: string; sessionId: string; version: number; status: string }>(action.path, "POST", action.body);
      if (!mounted.current) return;
      if (receipt.operationId !== action.body.operationId || (action.target && receipt.sessionId !== action.target) || !Number.isInteger(receipt.version) || !["DRAFT", "PUBLISHED", "CANCELLED"].includes(receipt.status)) throw new Error("The save result could not be verified. Retry the original operation.");
      pendingRef.current = null; setPending(null); setEditing(false); setRecord(null); setSelected([]); setReason(""); setNotice(`${action.label} confirmed.`); committed = true;
    } catch (failure) {
      if (failure instanceof ScheduleFailure && failure.status >= 400 && failure.status < 500 && ![408, 429].includes(failure.status)) {
        pendingRef.current = null; setPending(null);
      }
      report(failure);
    } finally { writing.current = false; if (mounted.current) { setBusy(false); if (committed) void load(undefined, true); } }
  }
  const change = (key: keyof Form, value: string) => setForm(old => ({ ...old, [key]: value }));
  return <section className="card" aria-labelledby="module3-title" aria-busy={loading || busy}>
    <div className="schedule-top"><h2 id="module3-title" tabIndex={-1}>Module 3 · Evaluation and Belt Promotion</h2><button className="gold" disabled={locked || !coachName || !bands.length} onClick={() => edit(null)}>Plan an evaluation</button></div>
    <p>Newly White Belt · 3–10 Students · Manila time. No payment or training-session deduction.</p>
    {offline && <p className="notice warning" role="status">You are offline. Reconnect before loading or saving.</p>}
    {error && <p className="notice error" role="alert">{error}</p>}{notice && <p className="notice" role="status">{notice}</p>}
    {seconds > 0 && <p role="status">Retry available in {seconds}s. Your choices are preserved.</p>}
    {(loading || busy) && <p role="status">{busy ? "Saving evaluation…" : "Loading evaluations…"}</p>}
    {denied ? <a href="/login?next=%2Fschedule">Sign in with an authorized Admin account</a> : <>
      <button className="secondary" disabled={locked} onClick={() => void load(undefined, true)}>Refresh evaluations</button>
      {!loading && !error && rows.length === 0 && <p>No evaluations in this daily/weekly view.</p>}
      <ul className="schedule-records">{rows.map(row => <li key={row.id}><div><strong>{manilaDate(row.startsAt)} · {formatManilaTime(row.startsAt)}–{formatManilaTime(row.endsAt)}</strong>
        <p>{row.status} · {row.roster.length}/{row.capacity} Students · {row.coachName} · {row.areaName}</p>{row.cancellationReason && <p>Reason: {row.cancellationReason}</p>}</div>
        <button className="secondary" disabled={locked} onClick={() => edit(row)}>View evaluation</button></li>)}</ul>
      {cursor && <button disabled={locked} onClick={() => void load(cursor, true)}>Load more evaluations</button>}
      {editing && <form onSubmit={event => { event.preventDefault(); prepare("save"); }}><h3>{record ? "Evaluation details" : "Plan a Module 3 evaluation"}</h3>
        <fieldset disabled={locked || record?.status === "CANCELLED" || (!!record && Date.parse(record.startsAt) <= now)}><legend>Evaluation schedule</legend>
          <div className="schedule-fields"><label>Start date<input type="date" required value={form.date} onChange={e => change("date", e.target.value)} /></label>
            <TimeField id="module3-start" label="Start time · Manila" value={form.time} onChange={value => change("time", value)} />
            <label>End date<input type="date" required value={form.endDate} onChange={e => change("endDate", e.target.value)} /></label>
            <TimeField id="module3-end" label="End time · Manila" value={form.endTime} onChange={value => change("endTime", value)} />
            <label>Age group<select required value={form.ageBandId} onChange={e => change("ageBandId", e.target.value)}><option value="">Choose an age group</option>{bands.map(band => <option key={band.id} value={band.id}>{band.minAge}{band.maxAge === null ? "+" : `–${band.maxAge}`} years</option>)}</select></label>
            <label>Training area<select required value={form.areaId} onChange={e => change("areaId", e.target.value)}><option value="">Choose an area</option>{areas.map(area => <option key={area.id} value={area.id} disabled={!area.active}>{area.displayName}{area.active ? "" : " (inactive)"}</option>)}</select></label>
            <label>Capacity (3–10)<input required type="number" min={3} max={10} step={1} value={form.capacity} onChange={e => change("capacity", e.target.value)} /></label>
            <div><strong>Academy coach</strong><p>{coachName ?? "Configure exactly one active coach."}</p></div></div>
          <h3>Students with reviewed evaluation applications</h3><p>Modules 1 and 2 must be completed. Age group, conflicts and current eligibility are checked when saving.</p>
          {!loading && people.length === 0 && <p>No eligible Students with reviewed applications found. Review applications in Module 3 first.</p>}
          {people.map(person => <label className="schedule-check" key={person.applicationId}><input type="checkbox" checked={selected.includes(person.applicationId)} disabled={!selected.includes(person.applicationId) && selected.length >= Number(form.capacity)}
            onChange={e => setSelected(old => e.target.checked ? [...old, person.applicationId] : old.filter(id => id !== person.applicationId))} /> {person.studentName}</label>)}
          {selected.filter(id => !people.some(person => person.applicationId === id)).map(id => <p key={id}>{names.current.get(id) ?? "Previously selected Student"} · retained in roster <button type="button" className="secondary" onClick={() => setSelected(old => old.filter(value => value !== id))}>Remove</button></p>)}
          <p role="status">{selected.length}/{form.capacity} selected. At least 3 are required to publish.</p>
          <button type="button" className="secondary" onClick={() => void applicants()}>Refresh Students</button>{peopleCursor && <button type="button" onClick={() => void applicants(peopleCursor)}>Load more Students</button>}
          {record && <label>Reason for changes or cancellation<textarea maxLength={300} value={reason} onChange={e => setReason(e.target.value)} /></label>}
          <div className="actions"><button type="submit">{record?.status === "PUBLISHED" ? "Review changes" : "Review draft"}</button>
            {record?.status === "DRAFT" && <button className="gold" type="button" disabled={selected.length < 3} onClick={() => prepare("publish")}>Review publication</button>}
            {record && <button className="secondary" type="button" onClick={() => prepare("cancel")}>Review cancellation</button>}</div>
        </fieldset><button type="button" className="secondary" disabled={locked} onClick={() => setEditing(false)}>Close details</button></form>}
      {review && <section className="notice warning" role="region" aria-label="Review evaluation action"><h3>{review.label}</h3>
        <p>{form.date} {form.time} to {form.endDate} {form.endTime} · Manila · {selected.length}/{form.capacity} Students · {coachName}</p>
        <p>Training area: {areas.find(area => area.id === form.areaId)?.displayName ?? record?.areaName}</p>
        <ul>{selected.map(id => <li key={id}>{names.current.get(id) ?? "Previously selected Student"}</li>)}</ul>
        <p>{review.label.includes("Cancel") ? "The evaluation will be cancelled for its Students." : "The server will recheck the full roster, coach/area availability and conflicting bookings."}</p>
        {reason.trim() && <p>Reason: {reason.trim()}</p>}<div className="actions"><button className="secondary" disabled={busy} onClick={() => setReview(null)}>Go back</button><button className="gold" disabled={busy || offline || seconds > 0} onClick={() => void commit(review)}>Confirm {review.label.toLowerCase()}</button></div></section>}
      {pending && !busy && <div className="notice warning" role="status"><p>The original save result is unknown. Keep this page open and retry the same operation before making another change.</p><button disabled={offline || seconds > 0} onClick={() => void commit(pending)}>Retry original operation</button></div>}
    </>}
  </section>;
}
