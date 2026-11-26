"use client";

import { adminFetch } from "../../lib/admin-fetch";

import { AdminProgress } from "./AdminProgress";
import { PaymentReceiptViewer } from "./PaymentReceiptViewer";
import { readRecordedPaymentDecision } from "../../lib/payment-decision-recovery";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AdminBackLink } from "@/components/admin/AdminBackLink";
import type { AdminPaymentDetail, AdminPaymentQueue, DecideEnrollmentPaymentRequest, PaymentStatus, PaymentOutcomeDeliveryStatus } from "@shared/enrollment";

import type { RenewalDecisionPreview, RenewalDecisionReceipt } from "@shared/renewals";

type PaymentReview = AdminPaymentDetail | (Omit<AdminPaymentDetail, "checkout"> & {
  renewal: RenewalDecisionPreview;
  checkout: null;
});

const money = (centavos: number) => new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(centavos / 100);
const date = (value: string) => new Intl.DateTimeFormat("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
const badge = (status: PaymentStatus) => `badge ${status === "Pending" ? "badge-gold" : status === "Confirmed" ? "badge-forest" : "badge-danger"}`;
class PaymentFailure extends Error {
  constructor(readonly status: number, readonly retryAfter: string | null) { super("Payment request failed"); }
}
const message = (error: unknown) => error instanceof PaymentFailure && error.status === 401 ? "Your session expired. Sign in again."
  : error instanceof PaymentFailure && error.status === 403 ? "You do not have permission to review this payment."
  : error instanceof PaymentFailure && error.status === 409 ? "This payment changed. Reload its latest details before deciding."
  : error instanceof PaymentFailure && error.status === 429 ? "Too many requests. Wait a moment, then retry."
  : error instanceof PaymentFailure && [400, 413].includes(error.status) ? "The payment request was refused. Reload and check your input."
  : "Could not complete the request. Check your connection and retry.";

/**
 * Render the approved bounded Payments list or one actual payment review.
 * @param props.paymentId Optional route UUID; the authenticated layout and API enforce Admin access.
 * @returns Approved cards/table/dialog and loading, empty, conflict, terminal and uncertain recovery states.
 * @remarks No preview data, credentials or browser persistence. Decisions keep one immutable operation
 * through timeout/retry; stale replies and repeated clicks cannot replace the visible record.
 */
export function PaymentsManager({ paymentId }: { paymentId?: string }): React.JSX.Element {
  const [page, setPage] = useState<AdminPaymentQueue | null>(null);
  const [detail, setDetail] = useState<PaymentReview | null>(null);
  const [status, setStatus] = useState<PaymentStatus | "">("Pending");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [fresh, setFresh] = useState(false);
  const [progress, setProgress] = useState("");
  const busy = Boolean(progress);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const cooldown = useRef(0);
  const [verified, setVerified] = useState(false);
  const [reason, setReason] = useState("");
  const [action, setAction] = useState<"CONFIRM" | "REJECT" | null>(null);
  const [operation, setOperation] = useState<DecideEnrollmentPaymentRequest | null>(null);
  const mounted = useRef(false);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  async function request<T>(path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<T> {
    const current = new AbortController(); controller.current = current;
    const timer = window.setTimeout(() => current.abort(), timeoutMs);
    try {
      const response = await adminFetch(path, { ...init, cache: "no-store", signal: current.signal });
      if (!response.ok) throw new PaymentFailure(response.status, response.headers.get("Retry-After"));
      return await response.json() as T;
    } finally { window.clearTimeout(timer); }
  }

  function showFailure(failure: unknown): void {
    if (failure instanceof PaymentFailure && failure.status === 429) {
      const value = failure.retryAfter;
      const delay = value && /^\d+$/.test(value) ? Number(value) * 1000
        : value ? Date.parse(value) - Date.now() : NaN;
      cooldown.current = Date.now() + (Number.isFinite(delay) ? Math.max(1000, delay) : 60_000);
      setRetryAt(cooldown.current);
    }
    if (failure instanceof PaymentFailure && [401, 403].includes(failure.status)) {
      setDetail(null); setPage(null); setOperation(null); setReason(""); setVerified(false);
      setSessionExpired(failure.status === 401);
    }
    setError(message(failure));
  }

  async function load(interactive = false, cursor?: string): Promise<void> {
    if (inFlight.current || Date.now() < cooldown.current) return;
    inFlight.current = true;
    const currentGeneration = ++generation.current;
    setLoading(true); setFresh(false); setError(null);
    try {
      if (paymentId) {
        const value = await request<PaymentReview>(`/api/admin/payments/${encodeURIComponent(paymentId)}?activity=${interactive ? "interactive" : "background"}`);
        if (!mounted.current || currentGeneration !== generation.current) return;
        if (detail?.payment.version !== value.payment.version) { setVerified(false); setReason(""); }
        setDetail(value);
        if (value.payment.status !== "Pending") {
          if (!("renewal" in value)) setOperation(null); setVerified(false);
          setNotice(`Latest recorded status: ${value.payment.status}.`);
        }
      } else {
        const params = new URLSearchParams({ limit: "20", activity: interactive ? "interactive" : "background" });
        if (status) params.set("status", status);
        if (search.trim()) params.set("search", search.trim());
        if (cursor) params.set("cursor", cursor);
        const value = await request<AdminPaymentQueue>(`/api/admin/payments?${params}`);
        if (!mounted.current || currentGeneration !== generation.current) return;
        setPage(value);
      }
      setFresh(true);
    } catch (failure) {
      if (mounted.current && currentGeneration === generation.current) showFailure(failure);
    } finally {
      if (mounted.current && currentGeneration === generation.current) { setLoading(false); inFlight.current = false; }
    }
  }

  useEffect(() => {
    if (!retryAt) return;
    const timer = window.setTimeout(() => setRetryAt(0), Math.max(0, retryAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [retryAt]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; ++generation.current; controller.current?.abort(); inFlight.current = false; };
    // The page keys this component by target. Filter changes are applied only by the search form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paymentId]);

  function review(kind: "CONFIRM" | "REJECT", source: HTMLButtonElement): void {
    if (!detail || !fresh || inFlight.current || operation || detail.payment.status !== "Pending" || (kind === "CONFIRM" && !verified)) return;
    opener.current = source; setAction(kind); dialog.current?.showModal(); cancel.current?.focus();
  }

  async function reconcileRenewal(original: DecideEnrollmentPaymentRequest) {
    const saved = await request<RenewalDecisionReceipt | null>(`/api/admin/renewals/operations/${original.operationId}`);
    if (!mounted.current || !saved) return false;
    acceptRenewal(saved, original);
    return true;
  }

  function acceptRenewal(saved: RenewalDecisionReceipt, original: DecideEnrollmentPaymentRequest) {
    if (saved.payment.id !== paymentId || saved.operationId !== original.operationId ||
      saved.decision !== original.decision || saved.payment.version !== original.expectedVersion + 1) throw new Error("Invalid decision receipt");
    setDetail(current => current && "renewal" in current ? {
      ...current, payment: saved.payment, renewal: { ...current.renewal, payment: saved.payment, canConfirm: false },
    } : current);
    setOperation(null); setVerified(false); setError(null);
    setNotice(saved.activation
      ? `Renewal confirmed. ${saved.activation.package.totalSessions} sessions activated through ${date(saved.activation.package.endsAt)} (Manila).`
      : "Renewal payment rejected.");
    heading.current?.focus();
  }

  async function decide(original: DecideEnrollmentPaymentRequest): Promise<void> {
    if (!paymentId || inFlight.current || Date.now() < cooldown.current) return;
    inFlight.current = true;
    setProgress(original.decision === "REJECT" ? "Rejecting payment…" : "Confirming payment…");
    setError(null); setNotice(null);
    const currentGeneration = ++generation.current;
    setOperation(original);
    const renewalPayment = !!detail && "renewal" in detail;
    try {
      if (renewalPayment) {
        const saved = await request<RenewalDecisionReceipt>(`/api/admin/renewal-payments/${paymentId}/decision`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(original),
        }, 30_000);
        if (mounted.current && currentGeneration === generation.current) acceptRenewal(saved, original);
        return;
      }
      const value = await request<AdminPaymentDetail>(`/api/admin/payments/${encodeURIComponent(paymentId)}/decision`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(original),
      }, 30_000);
      if (!mounted.current || currentGeneration !== generation.current) return;
      setDetail(value); setOperation(null); setVerified(false); setFresh(true);
      setNotice(`Payment ${value.payment.status.toLowerCase()}. ${value.grant ? "One package was activated with 10 granted sessions." : "No training package was activated."}`);
      heading.current?.focus();
    } catch (failure) {
      if (!mounted.current || currentGeneration !== generation.current) return;
      const definitive = failure instanceof PaymentFailure && [400, 401, 403, 409, 413].includes(failure.status);
      if (!renewalPayment && !definitive && !(failure instanceof PaymentFailure && failure.status === 429)) {
        setProgress("Checking the saved payment decision…");
        try {
          const saved = await readRecordedPaymentDecision(paymentId, original.expectedVersion,
            () => request<AdminPaymentDetail>(`/api/admin/payments/${encodeURIComponent(paymentId)}`));
          if (!mounted.current || currentGeneration !== generation.current) return;
          if (saved) {
            setDetail(saved); setOperation(null); setVerified(false); setFresh(true); setError(null);
            setNotice(`Payment ${saved.payment.status.toLowerCase()}. Saved status refreshed.`);
            heading.current?.focus(); return;
          }
        } catch (readFailure) {
          if (!mounted.current || currentGeneration !== generation.current) return;
          if (readFailure instanceof PaymentFailure && [401, 403].includes(readFailure.status)) { setNotice(null); showFailure(readFailure); return; }
        }
        setNotice(null);
      }
      if (definitive) { setOperation(null); setFresh(false); setVerified(false); }
      // Network/5xx/429 outcomes may follow a committed decision. Preserve the exact
      // original operation, target, version and reason; never create an automatic retry.
      showFailure(failure);
    } finally {
      if (mounted.current && currentGeneration === generation.current) { setProgress(""); inFlight.current = false; }
    }
  }

  async function retryEmail(): Promise<void> {
    if (!paymentId || !detail?.delivery || inFlight.current || !fresh || Date.now() < cooldown.current) return;
    const deliveryId = detail.delivery.id;
    const currentGeneration = ++generation.current;
    inFlight.current = true; setProgress("Retrying outcome email…"); setError(null); setNotice(null);
    try {
      const delivery = await request<PaymentOutcomeDeliveryStatus>(`/api/admin/payments/${encodeURIComponent(paymentId)}/notifications/${encodeURIComponent(deliveryId)}/retry`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      if (!mounted.current || currentGeneration !== generation.current) return;
      setDetail(current => current?.payment.id === paymentId ? { ...current, delivery } : current);
      setNotice(delivery.state === "Sent" ? "Email accepted by the provider. Mailbox delivery is not confirmed."
        : `Email status: ${delivery.state.toLowerCase()}. The recorded payment decision is unchanged.`);
    } catch (failure) {
      if (mounted.current && currentGeneration === generation.current) { setFresh(false); showFailure(failure); }
    } finally {
      if (mounted.current && currentGeneration === generation.current) { inFlight.current = false; setProgress(""); }
    }
  }

  const locked = loading || busy || retryAt > 0 || !fresh || Boolean(operation) || detail?.payment.status !== "Pending";
  const renewal = detail && "renewal" in detail ? detail.renewal : null;
  const checkout = detail?.checkout ?? (renewal ? {
    ...renewal.checkout, offerCode: renewal.checkout.offer.code,
    amountDueCentavos: renewal.checkout.offer.amountDueCentavos, includesUniform: false,
    classMinutes: renewal.checkout.offer.code === "EXPERIENCED_ELITE_RENEWAL" ? 60 : 90,
  } : null);
  return <section className="payments-view">
    {paymentId && <AdminBackLink href="/payments" aria-disabled={busy || Boolean(operation)} onClick={event => { if (busy || operation) event.preventDefault(); }}>Back to payments</AdminBackLink>}
    <div className="top"><div><p className="muted">Administrator / Payments</p>
      <h1 ref={heading} tabIndex={-1}>{paymentId ? "Payment review" : "Payments"}</h1>
      <p className="muted">Verify academy transfer records before confirming a payment. Times use Asia/Manila.</p></div>
      {!error && <button className="secondary" disabled={loading || busy || retryAt > 0} onClick={() => { void load(true); }}>{loading ? "Loading…" : "Refresh"}</button>}
    </div>
    {error && <div className="notice error" role="alert"><p>{error}</p>
      {sessionExpired ? <Link href="/login">Sign in again</Link> : <button className="secondary" disabled={loading || busy || retryAt > 0} onClick={() => { void load(true); }}>{retryAt ? "Retry available shortly" : `Reload latest ${paymentId ? "payment" : "payments"}`}</button>}
    </div>}
    {notice && <p className="notice info" role="status">{notice}</p>}
    <AdminProgress label={loading ? "Loading payment information…" : ""} />
    {detail?.payment.status !== "Pending" && <AdminProgress label={progress} />}
    {!fresh && (page || detail) && <p className="muted">Showing last loaded information. Reload before making a decision.</p>}
    {operation && !busy && <div className="notice warning" role="status"><p>Decision result is not confirmed. Refresh the payment or retry the original {operation.decision.toLowerCase()} decision. Changes are locked until reconciled.</p>
      {renewal && <button disabled={busy || loading} onClick={async () => {
        if (inFlight.current) return;
        inFlight.current = true; setProgress("Checking the original decision…");
        try { if (!await reconcileRenewal(operation) && mounted.current) setNotice("No decision has been recorded for this operation. You can retry the original decision."); }
        catch (failure) { if (mounted.current) showFailure(failure); }
        finally { inFlight.current = false; if (mounted.current) setProgress(""); }
      }}>Check original decision</button>}
      <button disabled={busy || loading} onClick={() => { void decide(operation); }}>Retry original decision</button></div>}

    {!paymentId && <>
      <form className="card" onSubmit={event => { event.preventDefault(); void load(true); }}>
        <div className="fields"><div><label htmlFor="payment-search">Student name</label><input id="payment-search" value={search} maxLength={80} disabled={loading} onChange={event => setSearch(event.target.value)} placeholder="Search by Student name" /></div>
          <div><label htmlFor="payment-status">Payment status</label><select id="payment-status" value={status} disabled={loading} onChange={event => setStatus(event.target.value as PaymentStatus | "")}>
            <option value="">All statuses</option>{(["Pending", "Confirmed", "Rejected"] as const).map(value => <option key={value}>{value}</option>)}
          </select></div></div><div className="actions"><button disabled={loading || retryAt > 0}>Apply filters</button></div>
      </form>
      {page && <div className="card"><p role="status">{page.items.length} payments on this page</p>
        {page.items.length ? <div className="table-wrap" tabIndex={0} role="region" aria-label="Payments table; scroll horizontally on small screens"><table>
          <caption className="muted">Submitted payment claims</caption><thead><tr><th scope="col">Student</th><th scope="col">Payment kind</th><th scope="col">Amount / method</th><th scope="col">Reference</th><th scope="col">Submitted (Manila)</th><th scope="col">Status</th><th scope="col">Action</th></tr></thead>
          <tbody>{page.items.map(item => <tr key={item.payment.id}><td><strong>{item.student.name}</strong><br /><span className="muted">{item.student.email}</span></td>
            <td>{item.kind === "RENEWAL" ? "Renewal" : "First enrollment"}</td><td>{money(item.payment.amountSentCentavos)}<br />{item.payment.method === "gcash" ? "GCash" : "QR Ph"}</td><td>{item.payment.reference}</td>
            <td>{date(item.payment.createdAt)}</td><td><span className={badge(item.payment.status)}>{item.payment.status}</span></td>
            <td><Link href={`/payments/${item.payment.id}`} aria-label={`View payment from ${item.student.name}`}>View payment →</Link></td></tr>)}</tbody>
        </table></div> : <p>No payments match these filters. Choose another status or return after a Student submits a payment.</p>}
        <div className="actions"><button className="secondary" disabled={loading || retryAt > 0} onClick={() => { void load(true); }}>First page</button>
          {page.nextCursor && <button className="secondary" disabled={loading || retryAt > 0 || !fresh} onClick={() => { void load(true, page.nextCursor!); }}>Next page</button>}</div>
      </div>}
    </>}

    {detail && checkout && <>
      <div className="grid payments-grid">
        <div className="card"><h2>{renewal ? "Renewal summary" : "Enrollment summary"}</h2><h3>{detail.student.name}</h3><p className="muted">{detail.student.email}</p>
          <dl><dt>Training</dt><dd>{renewal?.checkout.module ? `Module ${renewal.checkout.module} · Group Classes` : checkout.offerCode === "MODULE_1_GROUP" ? "Module 1 · Newly White Belt" : checkout.offerCode.startsWith("EXPERIENCED_ELITE_") ? "Elite Training · Experienced Student" : "Regular Training · Experienced Student"}</dd>
            <dt>Program</dt><dd>{checkout.program ?? "Introduction and Basic Fundamentals"}</dd><dt>Class type</dt><dd>{checkout.offerCode.startsWith("EXPERIENCED_ELITE_") ? "One-on-One Private Coaching" : "Group Classes"} · {checkout.classMinutes} minutes</dd>
            <dt>Sessions</dt><dd>{renewal && detail.payment.status === "Pending"
              ? `10 base + ${renewal.availableMedicalCredits} available medical credits = ${renewal.projectedTotalSessions}` : "8 paid + 2 bonus = 10 base sessions"}</dd><dt>Uniform</dt><dd>{checkout.includesUniform ? "Included" : "Not included"}</dd>
            <dt>Frequency</dt><dd>{checkout.frequency === 2 ? "Twice" : "Thrice"} a week</dd><dt>Availability</dt><dd>{checkout.availability === "weekday" ? "Weekday" : "Weekend"}</dd>
            <dt>Amount due</dt><dd>{money(checkout.amountDueCentavos)}</dd></dl>
          <p className="muted">These are the details submitted for this enrollment. The academy assigns the coach and training schedule separately.</p>
        </div>
        <div className="card"><h2>Submitted payment</h2><p><span className={badge(detail.payment.status)}>{detail.payment.status}</span></p>
          <dl><dt>Amount sent</dt><dd>{money(detail.payment.amountSentCentavos)}</dd><dt>Method</dt><dd>{detail.payment.method === "gcash" ? "GCash" : "QR Ph"}</dd>
            <dt>Reference</dt><dd>{detail.payment.reference}</dd><dt>Submitted</dt><dd>{date(detail.payment.createdAt)}</dd>
            <dt>Recipient</dt><dd>{detail.payment.method === "gcash" ? checkout.destination.gcash.payeeName : checkout.destination.qrPh.payeeName}</dd>
            {detail.payment.decidedAt && <><dt>Decision recorded</dt><dd>{date(detail.payment.decidedAt)}</dd></>}
            {detail.payment.reason && <><dt>Explanation</dt><dd>{detail.payment.reason}</dd></>}</dl>
          {checkout.destination.mode === "synthetic" && <p className="notice">Development demo destination · Not for payment. Review synthetic test claims only; do not transfer money.</p>}
          {detail.payment.receiptId ? <PaymentReceiptViewer key={detail.payment.id} paymentId={detail.payment.id} renewalReceiptId={renewal?.payment.receiptId} /> : <p className="muted">No receipt image — recorded before receipt uploads were required.</p>}
        </div>
      </div>
      {detail.grant && <div className="notice"><h2>Recorded training package</h2><p>{date(detail.grant.startsAt)} – {date(detail.grant.endsAt)} (Asia/Manila, end exclusive)</p>
        <p>{detail.grant.totalSessions} granted · {detail.grant.usedSessions} used · {detail.grant.remainingSessions} remaining</p></div>}
      {detail.delivery && <div className="card"><h2>Outcome email</h2>
        <p><span className={`badge ${detail.delivery.state === "Sent" ? "badge-forest" : detail.delivery.state === "Failed" ? "badge-danger" : "badge-gold"}`}>{detail.delivery.state === "Sent" ? "Provider accepted" : detail.delivery.state}</span></p>
        <p className="muted">{detail.delivery.state === "Sent" ? "The provider accepted this email. This does not confirm mailbox delivery."
          : "No provider acceptance is recorded. The Student’s in-app payment outcome remains available even if email fails."}</p>
        <p>Attempts: {detail.delivery.attemptCount} of 3{detail.delivery.acceptedAt ? ` · Accepted ${date(detail.delivery.acceptedAt)} (Manila)` : ""}</p>
        {["RETRY_LIMIT", "RETRY_WINDOW_EXPIRED"].includes(detail.delivery.reasonCode ?? "") && <p className="muted">Automatic-safe retry limits have been reached. Contact the academy administrator to review the delivery; the payment remains recorded.</p>}
        {detail.delivery.state !== "Sent" && <button className="secondary" disabled={loading || busy || retryAt > 0 || !fresh || Boolean(operation) || detail.delivery.attemptCount >= 3 || detail.delivery.reasonCode === "RETRY_WINDOW_EXPIRED"}
          onClick={() => { void retryEmail(); }}>{progress === "Retrying outcome email…" ? progress : "Retry outcome email"}</button>}
      </div>}
      {detail.payment.status === "Pending" ? <div className="card"><h2>Review decision</h2>
        <AdminProgress label={progress} />
        <label className="payment-check"><input type="checkbox" checked={verified} disabled={locked} onChange={event => setVerified(event.target.checked)} />
          <span>{checkout.destination.mode === "synthetic" ? "I verified this synthetic claim against the test record, including the receipt, recipient, full amount and reference." : "I checked the submitted receipt and independently verified the recipient, full amount and reference against the academy’s external payment record."}</span></label>
        <label htmlFor="payment-reason">Student-facing explanation {renewal ? "(required for rejection)" : "(optional)"}</label><textarea id="payment-reason" maxLength={300} value={reason} disabled={locked} onChange={event => setReason(event.target.value)} aria-describedby="payment-reason-help" />
        <p id="payment-reason-help" className="muted">Up to 300 characters. Do not include private banking details.</p>
        <div className="actions"><button className="gold" disabled={locked || !verified || (renewal !== null && !renewal.canConfirm)} onClick={event => review("CONFIRM", event.currentTarget)}>{progress === "Confirming payment…" ? progress : renewal ? "Confirm renewal" : "Confirm payment"}</button>
          <button className="secondary payment-reject" disabled={locked || (renewal !== null && !reason.trim())} onClick={event => review("REJECT", event.currentTarget)}>{progress === "Rejecting payment…" ? progress : "Reject payment"}</button></div>
        <p className="muted">{renewal ? (renewal.canConfirm ? "Confirmation starts a new package for one Manila calendar month and uses the available approved medical credits once." : "Confirmation is unavailable. Reload to check the current package and payment eligibility.") : "Confirmation activates one first training package for one Manila calendar month. Rejection keeps account approval and activates no package."}</p>
      </div> : <div className="notice"><p>This payment is {detail.payment.status.toLowerCase()}; its decision cannot be changed. {detail.payment.status === "Rejected" ? "The reference remains reserved. The Student may submit another claim using a different reference." : "No additional package is created by reloading this page."}</p></div>}
    </>}

    <dialog ref={dialog} aria-labelledby="payment-dialog-title" onClose={() => { setAction(null); if (opener.current && !opener.current.disabled) opener.current.focus(); else heading.current?.focus(); }}>
      <h2 id="payment-dialog-title">{action === "CONFIRM" ? (renewal ? "Confirm renewal?" : "Confirm payment?") : "Reject payment?"}</h2>
      <p>{detail?.student.name} · {detail ? money(detail.payment.amountSentCentavos) : ""}</p>
      <p>{action === "CONFIRM" && renewal ? `Activate ${renewal.projectedTotalSessions} sessions for one Manila calendar month. The renewed package replaces the previous package for new bookings. The final credit count is checked when you confirm.` : action === "CONFIRM" ? "This records a verified payment and activates exactly one first training package with 10 sessions. Validity begins at confirmation and ends one Manila calendar month later." : "No package will activate. Account approval stays unchanged, and this reference remains reserved."}</p>
      {reason.trim() && (!renewal || action === "REJECT") && <p>Explanation: {reason.trim()}</p>}
      <div className="actions"><button ref={cancel} className="secondary" onClick={() => dialog.current?.close()}>Cancel</button>
        <button onClick={() => {
          if (!detail || !action || inFlight.current) return;
          const body: DecideEnrollmentPaymentRequest = { operationId: crypto.randomUUID(), expectedVersion: detail.payment.version,
            decision: action, confirmed: true, ...(reason.trim() && (!renewal || action === "REJECT") ? { reason: reason.trim() } : {}) };
          dialog.current?.close(); void decide(body);
        }}>Confirm {action === "CONFIRM" ? (renewal ? "renewal" : "payment") : "rejection"}</button></div>
    </dialog>
  </section>;
}
