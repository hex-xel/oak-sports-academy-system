"use client";

import { adminFetch } from "../../lib/admin-fetch";
import { useEffect, useRef, useState } from "react";

/** Explicit Admin-authorized60-second image view. Clears its private URL on close/expiry/unmount. */
export function PaymentReceiptViewer({ paymentId, renewalReceiptId }: { paymentId: string; renewalReceiptId?: string | undefined }) {
  const [url, setUrl] = useState<string | null>(null); const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null); const active = useRef(true); const working = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null); const controller = useRef<AbortController | null>(null);
  const objectUrl = useRef<string | null>(null);
  function clearObjectUrl() { if (objectUrl.current) URL.revokeObjectURL(objectUrl.current); objectUrl.current = null; }
  useEffect(() => { active.current = true; return () => { active.current = false; clearObjectUrl(); controller.current?.abort(); if (timer.current) clearTimeout(timer.current); }; }, []);
  async function show() {
    if (working.current) return; working.current = true; setBusy(true); setError("");
    const abort = new AbortController(); controller.current = abort; const timeout = setTimeout(() => abort.abort(), 12_000);
    try {
      const path = renewalReceiptId ? `/api/admin/renewals/receipts/${renewalReceiptId}/content` : `/api/admin/payments/${paymentId}/receipt`;
      const response = await adminFetch(path, { cache: "no-store", signal: abort.signal });
      if (!response.ok) throw new Error();
      {
        const image = await response.blob();
        if (!["image/png", "image/jpeg"].includes(image.type) || image.size < 5120 || image.size > 5_242_880) throw new Error();
        if (!active.current) return;
        clearObjectUrl();
        objectUrl.current = URL.createObjectURL(image);
        setUrl(objectUrl.current);
        dialog.current?.showModal();
        timer.current = setTimeout(() => { clearObjectUrl(); setUrl(null); setError("Receipt view expired. Close and reopen it."); }, 60_000);
        return;
      }
    } catch { if (active.current) setError("Could not load receipt. Check your session and connection, then retry."); }
    finally { clearTimeout(timeout); working.current = false; if (active.current) setBusy(false); }
  }
  return <div><button className="secondary" disabled={busy} onClick={() => { void show(); }}>{busy ? "Loading receipt…" : "View receipt image"}</button>
    {!!error && <p role="status">{error}</p>}
    <dialog ref={dialog} aria-labelledby={`receipt-${paymentId}`} onClose={() => { clearObjectUrl(); setUrl(null); if (timer.current) clearTimeout(timer.current); }}>
      <h2 id={`receipt-${paymentId}`}>Private payment receipt</h2>
      {!url && !!error && <p role="status">{error}</p>}
      {url && <img src={url} alt="Student-submitted payment receipt" referrerPolicy="no-referrer" style={{ display: "block", maxWidth: "100%", maxHeight: "65dvh", objectFit: "contain" }}
        onError={() => { setUrl(null); setError("Image could not load. Close and retry the private view."); }} />}
      <p className="muted">Compare the image with the academy’s external payment record before confirming settlement.</p>
      <button className="secondary" onClick={() => dialog.current?.close()}>Close receipt</button>
    </dialog>
  </div>;
}
