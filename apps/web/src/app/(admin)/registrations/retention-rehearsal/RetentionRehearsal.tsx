"use client";

import { AdminProgress } from "@/components/admin/AdminProgress";
import { adminFetch } from "../../../../lib/admin-fetch";

import { useCallback, useEffect, useRef, useState } from "react";
import { AdminBackLink } from "@/components/admin/AdminBackLink";

type Case = { id: string; confirmedAt: string | null; completedAt: string | null; onHold: boolean };

/** Presents real private-file and database cleanup for marked development fixtures. */
export function RetentionRehearsal() {
  const [cases, setCases] = useState<Case[]>([]);
  const [selected, setSelected] = useState<Case | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const inFlight = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const response = await adminFetch("/api/admin/dev-retention", { cache: "no-store" });
      if (!response.ok) {
        setError(response.status === 401 ? "Your session has ended. Sign in again."
          : response.status === 404 ? "Development cleanup is disabled."
          : "Could not load cleanup cases. Try again.");
        return;
      }
      setCases((await response.json() as { cases: Case[] }).cases);
    } catch {
      setError("Could not load cleanup cases. Try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function clean(item: Case) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await adminFetch("/api/admin/dev-retention", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ caseId: item.id, confirmed: true }),
      });
      if (!response.ok) {
        setError(response.status === 409 ? "This case is on hold or no longer eligible for deletion."
          : response.status === 401 ? "Your session has ended. Sign in again."
          : "The result could not be confirmed. Reload the cases before trying again.");
        return;
      }
      const result = await response.json() as { status: "pending" | "complete" };
      await load();
      setNotice(result.status === "complete" ? "Cleanup complete. The deletion record was retained."
        : "Cleanup is pending. Use Retry cleanup to finish this case.");
    } catch {
      setError("The result could not be confirmed. Reload the cases before trying again.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <>
    <AdminBackLink href="/registrations">Back to Registrations</AdminBackLink>
    <h1>Retention cleanup</h1>
    <p className="muted">Confirm deletion of eligible development fixtures and their private files.</p>
    <section className="card" aria-label="Development cleanup cases" aria-busy={loading || busy}>
      {loading && <AdminProgress label="Loading cleanup cases…" />}
      {busy && <p role="status">Removing the profile and private files…</p>}
      {notice && <p className="notice info" role="status">{notice}</p>}
      {error && <div className="notice error" role="alert"><p>{error}</p>
        <button type="button" className="secondary" disabled={busy || loading} onClick={() => void load()}>Reload cases</button>
      </div>}
      {!loading && !error && !cases.length && <p>No development cleanup cases have been seeded.</p>}
      {cases.map(item => <div className="card" key={item.id}>
        <p>Case {item.id}</p>
        <p>{item.completedAt ? "Cleanup complete" : item.onHold ? "On hold" : item.confirmedAt ? "Cleanup pending" : "Awaiting Admin confirmation"}</p>
        {!item.completedAt && !item.onHold && <button type="button" className="secondary" disabled={busy || loading || !!error}
          onClick={() => {
            if (item.confirmedAt) void clean(item);
            else { setSelected(item); dialog.current?.showModal(); }
          }}>{item.confirmedAt ? "Retry cleanup" : "Review deletion"}</button>}
      </div>)}
    </section>
    <dialog ref={dialog} aria-labelledby="retention-confirm-title" onClose={() => setSelected(null)}>
      <h2 id="retention-confirm-title">Delete this Student?</h2>
      <p>The profile, account and private documents will be removed from development. The deletion record will be retained.</p>
      <div className="actions">
        <button type="button" className="secondary" onClick={() => dialog.current?.close()}>Cancel</button>
        <button type="button" onClick={() => {
          const item = selected;
          dialog.current?.close();
          if (item) void clean(item);
        }}>Confirm deletion</button>
      </div>
    </dialog>
  </>;
}
