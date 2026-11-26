"use client";
import { useEffect, useRef, useState } from "react";
import type { WeeklyScheduleRecommendation } from "@shared/scheduling";
import { ScheduleFailure, scheduleRequest, formatManilaTime, manilaDate, parseRecommendation } from "./schedule-client";
type Props = { students: readonly { id: string; name: string }[]; weekStart: string; locked: boolean; reviewLocked: boolean;
  onReview: (id: string) => void; onFailure: (error: unknown) => void };

/**
 * Optional read-only weekly recommendation inside the approved Admin editor; never applies a roster.
 * @param props Saved Student choices/week and existing protected navigation/error callbacks.
 * @returns Explicit loading, empty, unavailable, error/retry and versioned suggestion states.
 * @remarks No polling/cache/mutation replay. Root is keyed by session/version/week; unmount discards late replies.
 */
export function ScheduleRecommendations({ students, weekStart, locked, reviewLocked, onReview, onFailure }: Props) {
  const [studentId, setStudentId] = useState(""); const [result, setResult] = useState<WeeklyScheduleRecommendation | null>(null);
  const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const mounted = useRef(true); const generation = useRef(0); const pending = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; }; }, []);
  const hasStudent = students.some(row => row.id === studentId);
  async function review() {
    if (locked || pending.current || !hasStudent) return; pending.current = true; setBusy(true); setError(""); setResult(null);
    const stamp = ++generation.current;
    try {
      const value = await scheduleRequest<unknown>("recommendations", "POST", { studentId, weekStart });
      if (!mounted.current || stamp !== generation.current) return;
      setResult(parseRecommendation(value, studentId, weekStart));
    } catch (failure) {
      if (!mounted.current || stamp !== generation.current) return;
      setError(failure instanceof ScheduleFailure ? failure.message : "Could not load recommendations. Retry when ready.");
      if (failure instanceof ScheduleFailure && [401, 403, 429].includes(failure.status)) onFailure(failure);
    } finally { pending.current = false; if (mounted.current && stamp === generation.current) setBusy(false); }
  }
  return <section className="card schedule-recommendation" aria-labelledby="recommendation-title"><h2 id="recommendation-title">Review recommendation</h2>
    <p>Optional weekly suggestions for an eligible paid Student. Nothing is assigned or published by this review.</p>
    <p className="muted">Week of {weekStart} · Monday–Sunday · Manila</p>
    {!students.length ? <p>Load this saved session’s paid Student list to choose a Student.</p> : <label>Student<select value={hasStudent ? studentId : ""} disabled={locked || busy}
      onChange={event => { generation.current++; setStudentId(event.target.value); setResult(null); setError(""); }}><option value="">Choose a Student</option>{students.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>}
    <button className="secondary schedule-reload" disabled={locked || busy || !hasStudent} onClick={() => void review()}>{busy ? "Finding sessions…" : error ? "Retry recommendation" : "Find recommended sessions"}</button>
    {busy && <p role="status" aria-busy="true">Checking this week’s eligible classes…</p>}
    {!!error && <p className="notice error" role="alert">{error}</p>}
    {result && hasStudent && <div role="status"><h3>{result.targetCount} classes for this week</h3>
      <p>Existing assignments stay fixed. Other suggestions are not reserved; open each class and use the normal review workflow to assign a Student.</p>
      <p className="muted">Details can change. Eligibility and capacity will be checked again before any save.</p>
      <ul className="schedule-records">{result.selections.map(row => <li key={row.sessionId}><div><strong>{row.trainingKind === "module-1-group" ? "Module 1 Group" : `Experienced · ${row.program}`}</strong>
        <p>{manilaDate(row.startsAt)} · {formatManilaTime(row.startsAt)} – {manilaDate(row.endsAt) !== manilaDate(row.startsAt) ? `${manilaDate(row.endsAt)} ` : ""}{formatManilaTime(row.endsAt)}</p>
        <p>{row.coachName} · {row.areaName}</p><small>{row.fixed ? "Existing assignment · kept fixed" : "Suggestion only · no seat reserved"}</small></div>
        <button className="secondary" disabled={reviewLocked || busy} onClick={() => onReview(row.sessionId)}>View session</button></li>)}</ul>
      {reviewLocked && <p className="muted">Save your current edits or finish the current action before opening another class.</p>}
    </div>}
  </section>;
}
