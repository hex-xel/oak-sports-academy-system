"use client";

import { adminFetch } from "../../../lib/admin-fetch";

import { useEffect, useRef, useState } from "react";
import type { ConfirmYellowBeltPromotion, Module3Attempt, YellowBeltPromotion } from "@shared/module-3";
import { AdminProgress } from "../AdminProgress";

type Status = { studentId: string; eligible: boolean; version: number; latestAttempt: Module3Attempt | null; promotion: YellowBeltPromotion | null };
type Intent = { action: "promotion"; body: ConfirmYellowBeltPromotion };

/** Show the selected Student's evaluation and submit explicit, replayable Admin decisions. */
export function Module3Panel({ studentId, disabled }: { studentId: string; disabled: boolean }): React.JSX.Element {
  const path = `/api/admin/training/students/${encodeURIComponent(studentId)}/module-3`;
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState<Intent | null>(null);
  const flight = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setBusy("Loading Module 3…");
    void adminFetch(path, { cache: "no-store", signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const value = await response.json() as Status;
      if (value.studentId !== studentId) throw new Error();
      setStatus(value);
    }).catch(() => { if (!controller.signal.aborted) setError("Couldn’t load Module 3. Refresh to try again."); })
      .finally(() => { if (!controller.signal.aborted) setBusy(""); });
    return () => controller.abort();
  }, [path, studentId]);

  async function refresh(): Promise<void> {
    const response = await adminFetch(path, { cache: "no-store" });
    if (!response.ok) throw new Error();
    const value = await response.json() as Status;
    if (value.studentId !== studentId) throw new Error();
    setStatus(value);
  }

  async function save(intent: Intent): Promise<void> {
    if (flight.current || disabled) return;
    flight.current = true;
    setPending(intent);
    setBusy("Confirming promotion…");
    setError("");
    try {
      const response = await adminFetch(`${path}/${intent.action}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(intent.body),
      });
      if (response.status >= 500) throw new Error();
      setPending(null);
      if (!response.ok) {
        setStatus(null);
        setError("The decision could not be saved. Refresh Module 3 before trying again.");
        return;
      }
      setStatus(null);
      try { await refresh(); } catch { setError("Decision saved. Refresh to see the updated record."); }
    } catch {
      setError("Save result unconfirmed. Retry the original decision.");
    } finally {
      flight.current = false;
      setBusy("");
    }
  }

  function start(action: Intent["action"]): void {
    if (!status || !window.confirm("Confirm promotion to Yellow Belt?")) return;
    const base = { operationId: crypto.randomUUID(), expectedVersion: status.version, confirmed: true as const };
    if (action === "promotion" && status.latestAttempt?.result === "Passed") {
      void save({ action, body: { ...base, evaluationId: status.latestAttempt.id } });
    }
  }

  return <section className="module-record module-stack" aria-label="Module 3 evaluation and promotion">
    <h3>Module 3 · Evaluation and Belt Promotion</h3>
    <AdminProgress label={busy} />
    {error && <p role="alert">{error}</p>}
    {status?.promotion && <p>Promoted to Yellow Belt</p>}
    {status?.latestAttempt && <p>Attempt {status.latestAttempt.attempt} · {status.latestAttempt.result}</p>}
    {status && !status.eligible && !status.latestAttempt && <p>Complete Modules 1 and 2 to unlock evaluation.</p>}
    <fieldset disabled={disabled || !!busy || !!pending}>
      <p>Record new evaluation results using the appointment checklist above. Belt promotion is a separate decision.</p>
      {status?.latestAttempt?.result === "Passed" && !status.promotion &&
        <button type="button" onClick={() => start("promotion")}>Promote to Yellow Belt</button>}
      <button type="button" className="secondary" onClick={() => {
        setBusy("Refreshing Module 3…"); setError("");
        void refresh().catch(() => setError("Couldn’t refresh Module 3. Try again.")).finally(() => setBusy(""));
      }}>Refresh Module 3</button>
    </fieldset>
    {pending && !busy && <button type="button" disabled={disabled} onClick={() => void save(pending)}>Retry original decision</button>}
  </section>;
}
