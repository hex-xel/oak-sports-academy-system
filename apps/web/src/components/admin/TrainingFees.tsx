"use client";

import { adminFetch } from "../../lib/admin-fetch";

import { AdminProgress } from "./AdminProgress";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { AdminTrainingOffer } from "@shared/enrollment";
import { formatPhpAmountDraft as formatFeeDraft } from "@shared/php-amount-input";

const money = (value: number) => new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(value / 100);
const title = (offer: AdminTrainingOffer) => {
  switch (offer.offerCode) {
    case "MODULE_1_GROUP": return "Module 1 Group";
    case "MODULE_1_GROUP_RENEWAL": return "Module 1 Group renewal";
    case "MODULE_2_GROUP_RENEWAL": return "Module 2 Group renewal";
    case "EXPERIENCED_GROUP_RENEWAL": return "Experienced Group renewal";
    case "EXPERIENCED_ELITE_RENEWAL": return "Elite Training renewal";
    case "EXPERIENCED_ELITE_UNIFORM": return "Elite Training · With uniform";
    case "EXPERIENCED_ELITE_NO_UNIFORM": return "Elite Training · Without uniform";
    default: return `Experienced Group · ${offer.includesUniform ? "With" : "Without"} uniform`;
  }
};
class FeeFailure extends Error { constructor(readonly status: number) { super("Fee request failed"); } }

/**
 * Render the approved limited fee editor with explicit versioned confirmation and safe recovery.
 * @returns Training offer catalog and fee-only editor; existing shell supplies crest and ordered navigation.
 * @remarks No preview data or package-rule/eligibility edit. Ambiguous saves lock until reload;
 * safe draft is retained, stale replies ignored and no automatic retry/persistence is introduced.
 */
export function TrainingFees(): React.JSX.Element {
  const [offers, setOffers] = useState<AdminTrainingOffer[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [fee, setFee] = useState(""); const [progress, setProgress] = useState(""); const busy = Boolean(progress); const [fresh, setFresh] = useState(false);
  const [feeTouched, setFeeTouched] = useState(false); const [feeWarning, setFeeWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null); const [notice, setNotice] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const mounted = useRef(false); const inFlight = useRef(false); const generation = useRef(0);
  const abort = useRef<AbortController | null>(null); const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null); const review = useRef<HTMLButtonElement>(null); const heading = useRef<HTMLHeadingElement>(null);
  const selected = offers.find(offer => offer.id === selectedId);
  const draft = formatFeeDraft(fee); const centavos = draft.centavos ?? 0; const valid = draft.centavos !== null;
  const fieldError = feeTouched ? draft.error : null;
  function selectFee(amount: number): void {
    setFee(formatFeeDraft((amount / 100).toFixed(2)).display); setFeeTouched(false); setFeeWarning(null);
  }

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const controller = new AbortController(); abort.current = controller;
    const timer = window.setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await adminFetch(path, { ...init, signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new FeeFailure(response.status);
      return await response.json() as T;
    } finally { window.clearTimeout(timer); }
  }
  function failed(failure: unknown): void {
    if (failure instanceof FeeFailure && [401, 403].includes(failure.status)) { setOffers([]); setSelectedId(null); setFee(""); setExpired(failure.status === 401); }
    setError(failure instanceof FeeFailure && failure.status === 409 ? "This fee changed. Reload current offers, review your draft and confirm again."
      : failure instanceof FeeFailure && failure.status === 401 ? "Your session expired. Sign in again."
      : failure instanceof FeeFailure && failure.status === 403 ? "You do not have permission to manage these fees."
      : failure instanceof FeeFailure && failure.status === 400 ? "The fee request was refused. Reload and check the amount."
      : "The result could not be confirmed. Reload current offers before reviewing another change.");
  }
  async function load(interactive = false): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true; const current = ++generation.current; setProgress("Loading current offers…"); setFresh(false); setError(null);
    try {
      const data = await request<{ offers: AdminTrainingOffer[] }>(`/api/admin/training/offers${interactive ? "?activity=interactive" : ""}`);
      if (!mounted.current || current !== generation.current) return;
      setOffers(data.offers); setFresh(true);
      if (!selectedId && data.offers[0]) { setSelectedId(data.offers[0].id); selectFee(data.offers[0].amountDueCentavos); }
    } catch (failure) { if (mounted.current && current === generation.current) failed(failure); }
    finally { if (mounted.current && current === generation.current) { inFlight.current = false; setProgress(""); } }
  }
  useEffect(() => {
    mounted.current = true; void load();
    return () => { mounted.current = false; ++generation.current; abort.current?.abort(); inFlight.current = false; };
    // Initial load only; refresh and saves are explicit, with no background polling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  async function save(): Promise<void> {
    if (!selected || !fresh || !valid || inFlight.current) return;
    const target = selected; const amount = centavos;
    dialog.current?.close(); inFlight.current = true; const current = ++generation.current;
    setProgress("Saving training fee…"); setError(null); setNotice(null);
    try {
      const data = await request<{ offer: AdminTrainingOffer }>(`/api/admin/training/offers/${encodeURIComponent(target.id)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedVersion: target.version, amountDueCentavos: amount, confirmed: true }),
      });
      if (!mounted.current || current !== generation.current) return;
      setOffers(values => values.map(value => value.id === data.offer.id ? data.offer : value)); selectFee(data.offer.amountDueCentavos);
      setNotice("Fee saved for future checkouts. Existing checkout, payment and paid package amounts are unchanged."); heading.current?.focus();
    } catch (failure) { if (mounted.current && current === generation.current) { setFresh(false); failed(failure); } }
    finally { if (mounted.current && current === generation.current) { inFlight.current = false; setProgress(""); } }
  }
  return <section><div className="top-bar"><div><small>Administrator / Training</small><h1 ref={heading} tabIndex={-1}>Training offer fees</h1></div>
    <button className="secondary" disabled={busy} onClick={() => { void load(true); }}>{busy ? "Loading…" : "Reload current offers"}</button></div>
    <p className="notice">Fee changes apply only to future checkouts. Existing checkout and paid-package terms remain frozen.</p>
    {error && <div className="notice error" role="alert">{error}{expired && <p><Link href="/login">Sign in again</Link></p>}</div>}
    {notice && <p className="notice" role="status">{notice}</p>}
    <AdminProgress label={progress} />
    {!busy && fresh && offers.length === 0 && <p className="card">No approved offers are available. Contact the academy administrator.</p>}
    <div className="grid"><div className="card"><h2>Training offers</h2><div className="table-wrap" tabIndex={0} role="region" aria-label="Training fees; scroll horizontally on small screens"><table><caption>Current academy fees</caption>
      <thead><tr><th scope="col">Offer</th><th scope="col">Fee</th><th scope="col">Action</th></tr></thead><tbody>{offers.map(offer => <tr key={offer.id}>
        <td>{title(offer)}<br /><small>{offer.offerCode.endsWith("_RENEWAL") ? "10 base sessions · No uniform" : "8 paid + 2 bonus"} · {offer.classMinutes} minutes · Version {offer.version}</small></td><td>{money(offer.amountDueCentavos)}</td>
        <td><button className="secondary" disabled={busy || !fresh} aria-label={`Edit ${title(offer)} fee`} onClick={() => { setSelectedId(offer.id); selectFee(offer.amountDueCentavos); setNotice(null); }}>Edit</button></td></tr>)}</tbody>
    </table></div></div>
    <form className="card" onSubmit={event => { event.preventDefault(); if (selected && fresh && valid && !busy) { dialog.current?.showModal(); cancel.current?.focus(); } }}>
      <h2>Edit fee</h2><p>{selected ? title(selected) : "Select an offer"}</p>
      <label htmlFor="training-fee">New fee (PHP)</label><input id="training-fee" type="text" inputMode="decimal" value={fee} maxLength={24} required disabled={busy || !selected || !fresh}
        onKeyDown={event => { if (event.key === ",") { event.preventDefault(); setFeeWarning("Commas are added automatically. Use a decimal point for centavos."); } }}
        onChange={event => {
          const input = event.currentTarget;
          if ((event.nativeEvent as InputEvent).data === ",") { setFeeWarning("Commas are added automatically. Use a decimal point for centavos."); return; }
          const logicalPosition = input.value.slice(0, input.selectionStart ?? input.value.length).replace(/,/g, "").length;
          const next = formatFeeDraft(input.value);
          setFee(next.display); setFeeTouched(true); setFeeWarning(null);
          requestAnimationFrame(() => {
            if (document.activeElement !== input) return;
            let position = 0; let count = 0;
            while (position < next.display.length && count < logicalPosition) { if (next.display[position] !== ",") ++count; ++position; }
            input.setSelectionRange(position, position);
          });
        }}
        onPaste={event => {
          const pasted = event.clipboardData.getData("text").trim();
          if (pasted.includes(",") && !/^\d{1,3}(?:,\d{3})+(?:\.\d{0,2})?$/.test(pasted)) {
            event.preventDefault(); setFeeWarning("Use a format like 6,499.50. Commas separate thousands; the decimal point separates centavos.");
          }
        }}
        onBlur={() => { setFeeTouched(true); if (draft.centavos !== null) setFee(formatFeeDraft((draft.centavos / 100).toFixed(2)).display); }}
        aria-invalid={Boolean(fieldError)} aria-describedby={`fee-help${fieldError || feeWarning ? " fee-feedback" : ""}`}
        style={fieldError ? { borderColor: "var(--danger)" } : undefined} />
      <p id="fee-help" className="muted">Type the amount, e.g. 6499 → 6,499. A decimal point is optional for centavos (6,499.50). Current fee: {selected ? money(selected.amountDueCentavos) : "unavailable"}.</p>
      {(fieldError || feeWarning) && <p id="fee-feedback" role={fieldError ? "alert" : "status"} className={fieldError ? "error-text" : "muted"}>{fieldError ?? feeWarning}</p>}
      {!fresh && offers.length > 0 && <p className="muted">Showing last loaded fees. Reload before saving. Your draft is retained.</p>}
      <p className="muted">This editor changes the fee only.</p>
      <button ref={review} type="submit" disabled={busy || !fresh || !selected || !valid || centavos === selected.amountDueCentavos}>Save fee</button>
    </form></div>
    <dialog ref={dialog} aria-labelledby="fee-dialog-title" onClose={() => { if (review.current && !review.current.disabled) review.current.focus(); else heading.current?.focus(); }}>
      <h2 id="fee-dialog-title">Confirm fee change?</h2><p>{selected ? title(selected) : ""}: {selected ? money(selected.amountDueCentavos) : ""} → {money(centavos)}</p>
      <p>Applies only to checkouts created after this change. Existing checkout, payment and paid-package amounts remain unchanged.</p>
      <div className="actions"><button ref={cancel} className="secondary" onClick={() => dialog.current?.close()}>Cancel</button><button disabled={busy} onClick={() => { void save(); }}>Save fee</button></div>
    </dialog>
  </section>;
}
