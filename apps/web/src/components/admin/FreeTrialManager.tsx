"use client";

import { adminFetch } from "../../lib/admin-fetch";

import { FreeTrialFeedbackFields, FreeTrialFeedbackSummary, readFreeTrialFeedback } from "./FreeTrialFeedback";
import { AdminProgress } from "./AdminProgress";
import { TrialSlotsManager } from "./TrialSlotsManager";

import { useEffect, useState, useId, useCallback, useRef } from "react";
import Link from "next/link";
import { manilaCalendar } from "@shared/manila-calendar";
import type {
  AdminRegistrationListItem,
  AdminRegistrationDetail,
  ScheduleTrialResponse,
  AssessmentDecisionResponse,
  AssessmentDecisionRequest,
  FreeTrialAssessmentResult,
  NotificationRetryResponse,
} from "@shared/index";

/**
 * Format Manila session date and time.
 */
function formatSessionDate(isoString: string | null | undefined): string {
  if (!isoString) return "—";
  try {
    return new Intl.DateTimeFormat("en-PH", {
      timeZone: "Asia/Manila",
      dateStyle: "full",
      timeStyle: "short",
    }).format(new Date(isoString));
  } catch {
    return isoString;
  }
}

type TrialQueue = "all" | "upcoming" | "waiting_result" | "APPROVED" | "REJECTED";

interface FreeTrialManagerProps {
  initialQueue?: TrialQueue;
  initialApplicationId?: string | undefined;
}

export function FreeTrialManager({
  initialApplicationId,
  initialQueue = "all",
}: FreeTrialManagerProps): React.JSX.Element {
  const categoryId = useId();
  const applicantSelectId = useId();
  const applicantSearchId = useId();
  const dateId = useId();
  const dateHelpId = useId();
  const timeId = useId();
  const durationId = useId();
  const capacityId = useId();

  const [category, setCategory] = useState<TrialQueue>(initialQueue);

  // Available applications list
  const [applications, setApplications] = useState<AdminRegistrationListItem[]>([]);
  const [applicantSearch, setApplicantSearch] = useState("");
  const [appliedApplicantSearch, setAppliedApplicantSearch] = useState("");
  const [nextApplicantCursor, setNextApplicantCursor] = useState<string | null>(null);
  const [selectedAppId, setSelectedAppId] = useState<string>(initialApplicationId || "");
  const [selectedDetail, setSelectedDetail] = useState<AdminRegistrationDetail | null>(null);

  const [listFailed, setListFailed] = useState(false);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [actionProgress, setActionProgress] = useState("");
  const actionBusy = Boolean(actionProgress);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Trial form inputs
  const [trialDate, setTrialDate] = useState("");
  const [today, setToday] = useState("");
  const [dateError, setDateError] = useState<string | null>(null);
  const [trialTime, setTrialTime] = useState("09:00");
  const [durationMinutes, setDurationMinutes] = useState("90");
  const [capacity, setCapacity] = useState("10");

  const formRef = useRef<HTMLFormElement>(null);
  const decisionBusy = useRef(false);
  const lastDecision = useRef<{ fingerprint: string; operationId: string } | null>(null);
  const [assessmentReview, setAssessmentReview] = useState<FreeTrialAssessmentResult | null>(null);
  const [trialStarted, setTrialStarted] = useState(false);
  const [trialEnded, setTrialEnded] = useState(false);
  const trialStart = selectedDetail?.trial?.startsAt;
  const trialEnd = selectedDetail?.trial?.endsAt;
  useEffect(() => {
    const end = trialEnd ? Date.parse(trialEnd) : Infinity;
    const ready = () => setTrialEnded(Date.now() >= end);
    ready();
    const delay = end - Date.now();
    if (delay > 0 && delay <= 2_147_483_647) {
      const timer = window.setTimeout(ready, delay + 1);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [trialEnd]);
  useEffect(() => {
    const start = trialStart ? Date.parse(trialStart) : Infinity;
    const ready = () => setTrialStarted(Date.now() >= start);
    ready();
    const delay = start - Date.now();
    if (delay > 0 && delay <= 2_147_483_647) {
      const timer = window.setTimeout(ready, delay + 1);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [trialStart]);

  // Rejection reason input
  const [rejectionReason, setRejectionReason] = useState("");
  useEffect(() => { setRejectionReason(""); setAssessmentReview(null); }, [selectedAppId]);

  // Confirmation modal state
  const [modalAction, setModalAction] = useState<"schedule" | "approve" | "reject" | "no-show" | null>(null);
  const [modalPrompt, setModalPrompt] = useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const updateToday = () => setToday(manilaCalendar().date);
    updateToday();
    const timer = window.setInterval(updateToday, 60_000);
    window.addEventListener("focus", updateToday);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", updateToday); };
  }, []);

  // Load applicant list on mount
  const loadApplications = useCallback(async (cursor?: string, signal?: AbortSignal) => {
    setLoadingList(true);
    setListFailed(false);
    try {
      const query = new URLSearchParams({ limit: "20", ...(cursor ? { cursor } : {}),
        ...(appliedApplicantSearch ? { search: appliedApplicantSearch } : {}) });
      if (category === "upcoming" || category === "waiting_result") query.set("trialQueue", category);
      if (category === "APPROVED" || category === "REJECTED") query.set("status", category);
      const response = await adminFetch(`/api/admin/registrations?${query}`, { signal: signal ?? null });
      if (!response.ok) throw new Error("Registration list unavailable");
      const data = (await response.json()) as { items: AdminRegistrationListItem[]; nextCursor?: string | null };
      if (signal?.aborted) return;
      setApplications(previous => cursor ? [...previous, ...data.items] : data.items);
      setNextApplicantCursor(data.nextCursor ?? null);
      setSelectedAppId(previous => previous || data.items[0]?.id || "");
    } catch {
      if (!signal?.aborted) setListFailed(true);
    } finally {
      if (!signal?.aborted) setLoadingList(false);
    }
  }, [appliedApplicantSearch, category]);

  useEffect(() => {
    const controller = new AbortController();
    void loadApplications(undefined, controller.signal);
    return () => controller.abort();
  }, [loadApplications]);

  // Load selected applicant details whenever selection changes
  const loadDetail = useCallback(async (appId: string, signal?: AbortSignal) => {
    if (!appId) {
      setSelectedDetail(null);
      return;
    }
    setLoadingDetail(true);
    setErrorMessage(null);
    try {
      const response = await adminFetch(`/api/admin/registrations/${appId}`, { signal: signal ?? null });
      if (response.ok) {
        const detail = (await response.json()) as AdminRegistrationDetail;
        if (signal?.aborted) return;
        setSelectedDetail(detail);
        setDateError(null);

        // Prepopulate trial form if already scheduled
        if (detail.trial) {
          const local = manilaCalendar(new Date(detail.trial.startsAt));
          setTrialDate(local.date);
          setTrialTime(local.time);
          setCapacity(String(detail.trial.capacity));
        }
      } else {
        setErrorMessage("Failed to load Student details.");
      }
    } catch {
      if (!signal?.aborted) setErrorMessage("Could not reach service to load details.");
    } finally {
      if (!signal?.aborted) setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setSelectedDetail(null);
    if (selectedAppId) void loadDetail(selectedAppId, controller.signal);
    else setLoadingDetail(false);
    return () => controller.abort();
  }, [selectedAppId, loadDetail]);

  /**
   * Open confirmation modal before executing critical scheduling or decision actions.
   */
  function openConfirmModal(action: "schedule" | "approve" | "reject" | "no-show", promptText: string): void {
    setModalAction(action);
    setModalPrompt(promptText);
    dialogRef.current?.showModal();
  }

  function closeConfirmModal(): void {
    dialogRef.current?.close();
    setModalAction(null);
  }

  /**
   * Execute trial scheduling after confirmation.
   */
  async function confirmScheduleTrial(): Promise<void> {
    if (!selectedDetail) return;
    if (!selectedDetail.selectedTrial && !validateTrialDate()) { closeConfirmModal(); return; }
    closeConfirmModal();
    setActionProgress("Saving trial schedule…");
    setErrorMessage(null);
    setNoticeMessage(null);

    // Compose startsAt and endsAt in Asia/Manila (UTC+08:00)
    const startIso = selectedDetail.selectedTrial?.startsAt ?? new Date(`${trialDate}T${trialTime}:00+08:00`).toISOString();
    const duration = parseInt(durationMinutes, 10) || 90;
    const endIso = selectedDetail.selectedTrial?.endsAt ?? new Date(new Date(startIso).getTime() + duration * 60 * 1000).toISOString();
    const cap = selectedDetail.selectedTrial?.capacity ?? (parseInt(capacity, 10) || 10);

    try {
      const response = await adminFetch(`/api/admin/registrations/${selectedDetail.id}/trial`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operationId: crypto.randomUUID(),
          version: selectedDetail.version,
          startsAt: startIso,
          endsAt: endIso,
          timezone: "Asia/Manila",
          capacity: cap,
          confirmed: true,
        }),
      });

      if (response.status === 409) {
        const conflict = await response.json().catch(() => ({})) as { code?: string };
        setErrorMessage(conflict.code === "SCHEDULE_ASSESSMENT_CONFLICT" ? "This assessment overlaps a training class. Review the schedules before confirming." : "This application was modified by another administrator. Please reload before saving.");
        return;
      }

      if (!response.ok) {
        const err = (await response.json().catch(() => ({}))) as { message?: string };
        throw new Error(err.message || "Failed to schedule free trial.");
      }

      const result = (await response.json()) as ScheduleTrialResponse;
      setNoticeMessage(
        `Free trial successfully scheduled for ${formatSessionDate(result.startsAt)}. Schedule email is ${result.delivery.state}.`,
      );
      // Refresh applicant detail to show updated trial state
      await loadDetail(selectedDetail.id);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Error scheduling trial.");
    } finally {
      setActionProgress("");
    }
  }

  /** Retry only the saved receipt email; preserve the application and selected schedule. */
  async function retryReceiptEmail(): Promise<void> {
    if (!selectedDetail || actionBusy) return;
    setActionProgress("Retrying registration email…"); setErrorMessage(null); setNoticeMessage(null);
    try {
      const response = await adminFetch(`/api/admin/registrations/${selectedDetail.id}/submission-email/retry`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      if (!response.ok) throw new Error("Could not confirm email status. Reload the Student before retrying.");
      const result = await response.json() as { state: string };
      setNoticeMessage(result.state === "SENT" ? "Registration email accepted by the email provider." : "Email has not been accepted yet. Review the updated status before retrying.");
      await loadDetail(selectedDetail.id);
    } catch (error) { setErrorMessage(error instanceof Error ? error.message : "Could not retry registration email."); }
    finally { setActionProgress(""); }
  }

  /** Recheck on submit and confirmation, including a dialog left open across Manila midnight. */
  function validateTrialDate(): boolean {
    const currentDate = manilaCalendar().date;
    setToday(currentDate);
    if (!trialDate || trialDate < currentDate) {
      setDateError("Choose today or a later date in Asia/Manila.");
      return false;
    }
    setDateError(null);
    return true;
  }

  function reviewAssessment(action: "approve" | "reject"): void {
    if (!selectedDetail?.trial || Date.parse(selectedDetail.trial.startsAt) > Date.now()) return;
    const form = formRef.current;
    if (!form || !form.reportValidity()) return;
    const result = readFreeTrialFeedback(form);
    if (!result) {
      setErrorMessage("Choose all five ratings and enter Needs Improvement comments before continuing.");
      return;
    }
    setErrorMessage(null);
    setAssessmentReview(result);
    const outcome = action === "approve" ? "Approve" : "Reject";
    openConfirmModal(action, `${outcome} ${applicantName}'s registration and send the assessment result by email?`);
  }

  async function confirmAssessment(decision: "APPROVE" | "REJECT", noShow = false): Promise<void> {
    if (!selectedDetail || (!assessmentReview && !noShow) || decisionBusy.current) return;
    decisionBusy.current = true;
    closeConfirmModal();
    setActionProgress("Saving assessment result…");
    setErrorMessage(null);
    setNoticeMessage(null);
    const input = {
      decision, version: selectedDetail.version, confirmed: true,
      ...(noShow ? { noShow: true as const } : assessmentReview ? { result: assessmentReview } : {}),
      ...(decision === "REJECT" && rejectionReason.trim() && { reason: rejectionReason.trim() }),
    } satisfies Omit<AssessmentDecisionRequest, "operationId">;
    const fingerprint = JSON.stringify([selectedDetail.id, input]);
    const original = lastDecision.current;
    const operationId = original?.fingerprint === fingerprint ? original.operationId : crypto.randomUUID();
    lastDecision.current = { operationId, fingerprint };

    try {
      const response = await adminFetch(`/api/admin/registrations/${selectedDetail.id}/decision`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...input, operationId }),
      });
      if (!response.ok) {
        setErrorMessage(response.status === 409 ? "The assessment is no longer available for this decision. Reload the Student details."
          : response.status === 400 || response.status === 422 ? "Review the ratings, improvement comments and recommendation."
          : "The result could not be confirmed. Review and retry the same decision.");
        return;
      }
      const result = await response.json() as AssessmentDecisionResponse;
      setNoticeMessage(`Assessment saved. Registration ${result.status.toLowerCase()}. Result email: ${result.delivery.state}.`);
      await loadDetail(selectedDetail.id);
      lastDecision.current = null;
    } catch {
      setErrorMessage("The result could not be confirmed. Review and retry the same decision.");
    } finally {
      decisionBusy.current = false;
      setActionProgress("");
    }
  }

  async function handleRetryEmail(deliveryId: string): Promise<void> {
    if (!selectedDetail) return;
    setActionProgress("Retrying email…");
    setErrorMessage(null);
    setNoticeMessage(null);

    try {
      const response = await adminFetch(
        `/api/admin/registrations/${selectedDetail.id}/emails/${deliveryId}/retry`,
        { method: "POST" },
      );

      if (!response.ok) {
        throw new Error("Notification retry failed. Delivery service may be temporarily unavailable.");
      }

      const result = (await response.json()) as NotificationRetryResponse;
      setNoticeMessage(
        `Notification dispatch retried: current delivery status is ${result.state} (attempt ${result.attemptCount}).`,
      );
      await loadDetail(selectedDetail.id);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Retry request failed.");
    } finally {
      setActionProgress("");
    }
  }

  const applicantName = selectedDetail
    ? [selectedDetail.profile.firstName, selectedDetail.profile.surname].filter(Boolean).join(" ")
    : "Student";

  const latestDelivery = selectedDetail?.deliveries?.[0];

  return (
    <>
      <TrialSlotsManager />
      {/* Category & Applicant Selector Card */}
      <div className="card">
        <h2>Free Trial &amp; Assessment Coordinator</h2>
        <form onSubmit={event => {
          event.preventDefault();
          const value = applicantSearch.trim();
          if (value !== appliedApplicantSearch) setAppliedApplicantSearch(value);
          else void loadApplications();
        }}>
          <label htmlFor={applicantSearchId}>Search Students</label>
          <input id={applicantSearchId} type="search" value={applicantSearch} maxLength={80}
            onChange={event => setApplicantSearch(event.target.value)} />
          <div className="actions">
            <button type="submit" disabled={loadingList || actionBusy}>Search</button>
          </div>
        </form>
        <div className="fields">
          <div>
            <label htmlFor={categoryId}>Category</label>
            <select
              id={categoryId}
              value={category}
              disabled={actionBusy}
              onChange={(e) => {
                setSelectedAppId("");
                setSelectedDetail(null);
                setApplications([]);
                setNextApplicantCursor(null);
                setCategory(e.target.value as TrialQueue);
              }}
            >
              <option value="all">All submitted Students</option>
              <option value="upcoming">Upcoming trials</option>
              <option value="waiting_result">Waiting for result</option>
              <option value="APPROVED">Approved</option>
              <option value="REJECTED">Rejected</option>
            </select>
          </div>

          <div>
            <label htmlFor={applicantSelectId}>Select Student</label>
            <select
              id={applicantSelectId}
              value={selectedAppId}
              onChange={(e) => setSelectedAppId(e.target.value)}
              disabled={loadingList || actionBusy}
            >
              {loadingList ? <option value="">Loading Students…</option> : applications.length === 0 && <option value="">{listFailed ? "Students unavailable" : appliedApplicantSearch ? "No Students match this search" : "No Students in this queue"}</option>}
              {applications.map((app) => (
                <option key={app.id} value={app.id}>
                  {app.applicantName} ({app.status}){app.enrollmentDaysLeft !== undefined &&
                    ` · ${app.enrollmentDaysLeft} ${app.enrollmentDaysLeft === 1 ? "day" : "days"} left to enroll`}
                </option>
              ))}
              {selectedAppId && !applications.some(app => app.id === selectedAppId) &&
                <option value={selectedAppId}>{selectedDetail?.profile.firstName ?? "Linked Student"}</option>}
            </select>
            {nextApplicantCursor && <button type="button" className="secondary" style={{ marginTop: 12 }} disabled={loadingList || actionBusy}
              onClick={() => void loadApplications(nextApplicantCursor)}>Load more Students</button>}
          </div>
        </div>
        <p className="muted" style={{ fontSize: "14px", marginTop: "12px" }}>
          Choose “Waiting for result” to find past trials with no assessment result recorded.
        </p>
      </div>

      <AdminProgress label={loadingList ? "Loading Students…" : loadingDetail ? "Loading Student details…" : ""} />

      {listFailed && <div className="notice error" role="alert">
        <p>Could not load Students. Try loading this queue again.</p>
        <button type="button" className="secondary" disabled={loadingList}
          onClick={() => void loadApplications()}>Retry Students</button>
      </div>}

      {errorMessage && (
        <div
          role="alert"
          className="notice error"
        >
          <p>{errorMessage}</p>
          <button
            type="button"
            className="secondary"
            onClick={() => selectedAppId && loadDetail(selectedAppId)}
            style={{ marginTop: "8px" }}
          >
            Reload details
          </button>
        </div>
      )}

      {noticeMessage && (
        <div
          role="status"
          className="notice info"
        >
          {noticeMessage}
        </div>
      )}

      <AdminProgress label={actionProgress} />
      {!loadingDetail && selectedDetail && (
        <>
          {/* Active Applicant Summary */}
          <div className="card">
            <div className="top-bar" style={{ marginBottom: "12px" }}>
              <h2>{applicantName}</h2>
              <span className="badge">{selectedDetail.status}</span>
            </div>
            <dl>
              <dt>Student type</dt>
              <dd>
                {selectedDetail.studentType === "newly-white-belt"
                  ? "New White Belt"
                  : "Experienced"}
              </dd>
              <dt>Email</dt>
              <dd>{selectedDetail.account.email}</dd>
              {selectedDetail.trial && (
                <>
                  <dt>Current scheduled session</dt>
                  <dd>
                    {formatSessionDate(selectedDetail.trial.startsAt)} (Capacity:{" "}
                    {selectedDetail.trial.capacity})
                  </dd>
                </>
              )}
            </dl>
            <p style={{ marginTop: "16px" }}>
              <Link href={`/registrations/${selectedDetail.id}`} style={{ fontWeight: 600 }}>
                View full profile &amp; documents →
              </Link>
            </p>
          </div>

          {/* Trial Scheduling Section */}
          <div className="card">
            <h2>{selectedDetail.selectedTrial?.automaticallyScheduled ? "Scheduled trial assessment" : selectedDetail.selectedTrial ? "Historical selected trial schedule" : "Historical trial assessment scheduling"}</h2>
            <p className="muted">All scheduled dates and times use Asia/Manila timezone (UTC+08:00).</p>
            {selectedDetail.submissionEmail && <div className="notice">
              <strong>Registration receipt email: {selectedDetail.submissionEmail.state === "SENT" ? "Accepted by provider" : selectedDetail.submissionEmail.state}</strong>
              <p className="muted">Attempts: {selectedDetail.submissionEmail.attempts}. Provider acceptance does not confirm inbox delivery.</p>
              {selectedDetail.submissionEmail.state !== "SENT" && ["New", "Free Trial Scheduled"].includes(selectedDetail.status) &&
                <button type="button" className="secondary" disabled={actionBusy} onClick={() => void retryReceiptEmail()}>
                  {actionBusy ? "Processing…" : "Retry registration email"}
                </button>}
            </div>}

            {selectedDetail.selectedTrial ? (
              <div>
                <dl>
                  <dt>Current assessment schedule</dt>
                  <dd>{formatSessionDate(selectedDetail.selectedTrial.startsAt)}</dd>
                  <dt>Ends</dt>
                  <dd>{formatSessionDate(selectedDetail.selectedTrial.endsAt)}</dd>
                  <dt>Session capacity</dt>
                  <dd>{selectedDetail.selectedTrial.capacity}</dd>
                </dl>
                {selectedDetail.selectedTrial.originalStartsAt && selectedDetail.selectedTrial.originalStartsAt !== selectedDetail.selectedTrial.startsAt &&
                  <p className="muted">Originally selected: {formatSessionDate(selectedDetail.selectedTrial.originalStartsAt)} – {formatSessionDate(selectedDetail.selectedTrial.originalEndsAt)}. The academy updated this schedule.</p>}
                <p className="muted">{selectedDetail.selectedTrial.automaticallyScheduled ? "Scheduled when registration was submitted. No further schedule confirmation is required. Account approval follows the assessment. Use Trial schedules above for reviewed schedule changes."
                  : selectedDetail.trial ? "This historical schedule has been confirmed." : "This registration predates automatic scheduling. Review its reserved schedule before confirming; existing reservation and email history are preserved."}</p>
                {!selectedDetail.selectedTrial.automaticallyScheduled && !selectedDetail.trial && selectedDetail.status === "New" && (
                  <button type="button" disabled={actionBusy} onClick={() => openConfirmModal(
                    "schedule",
                    `Confirm ${applicantName}'s assessment schedule on ${formatSessionDate(selectedDetail.selectedTrial?.startsAt)} and send the schedule email?`,
                  )}>{actionBusy ? "Processing…" : "Confirm schedule"}</button>
                )}
              </div>
            ) : <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!validateTrialDate()) return;
                openConfirmModal(
                  "schedule",
                  `Schedule free trial for ${applicantName} on ${trialDate} at ${trialTime} (Asia/Manila) with duration ${durationMinutes} minutes and capacity ${capacity}?`,
                );
              }}
            >
              <div className="fields">
                <div>
                  <label htmlFor={dateId}>Date</label>
                  <input
                    id={dateId}
                    type="date"
                    min={today || undefined}
                    value={trialDate}
                    onFocus={() => setToday(manilaCalendar().date)}
                    onChange={(e) => {
                      setTrialDate(e.target.value);
                      setDateError(e.target.value && e.target.value < manilaCalendar().date
                        ? "Choose today or a later date in Asia/Manila." : null);
                    }}
                    aria-invalid={Boolean(dateError || (today && trialDate && trialDate < today))}
                    aria-describedby={dateHelpId}
                    required
                    disabled={actionBusy}
                  />
                  <p id={dateHelpId} role={dateError ? "alert" : undefined} className="muted"
                    style={dateError ? { color: "var(--danger)" } : undefined}>
                    {dateError ?? "Today or later only (Asia/Manila)."}
                  </p>
                </div>
                <div>
                  <label htmlFor={timeId}>Start time</label>
                  <input
                    id={timeId}
                    type="time"
                    value={trialTime}
                    onChange={(e) => setTrialTime(e.target.value)}
                    required
                    disabled={actionBusy}
                  />
                </div>
                <div>
                  <label htmlFor={durationId}>Duration (minutes)</label>
                  <input
                    id={durationId}
                    type="number"
                    min="15"
                    max="240"
                    step="15"
                    value={durationMinutes}
                    onChange={(e) => setDurationMinutes(e.target.value)}
                    required
                    disabled={actionBusy}
                  />
                </div>
                <div>
                  <label htmlFor={capacityId}>Session capacity</label>
                  <input
                    id={capacityId}
                    type="number"
                    min="1"
                    max="10"
                    step="1"
                    value={capacity}
                    onChange={(e) => setCapacity(e.target.value)}
                    required
                    disabled={actionBusy}
                  />
                </div>
              </div>

              <div className="actions" style={{ marginTop: "24px" }}>
                <button type="submit" disabled={actionBusy || !trialDate || !trialTime || Boolean(today && trialDate < today)}>
                  {actionBusy ? "Processing…" : "Schedule trial"}
                </button>
              </div>
            </form>}

            {/* Email delivery state & explicit retry */}
            {latestDelivery && latestDelivery.kind === "TRIAL" && (
              <div
                className="notice"
                style={{
                  marginTop: "20px",
                  borderLeftColor:
                    latestDelivery.state === "FAILED" ? "var(--danger)" : "var(--gold)",
                }}
              >
                <strong>Schedule notification: {latestDelivery.outdated ? "Previous schedule" : latestDelivery.state}</strong>
                <p className="muted" style={{ fontSize: "14px", margin: "4px 0 8px" }}>
                  {latestDelivery.outdated ? "This confirmation belongs to the previous schedule. Review the schedule-change emails in Trial schedules above." : "Provider acceptance and the saved appointment are tracked separately."}
                </p>
                {latestDelivery.state === "FAILED" && !latestDelivery.outdated && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => handleRetryEmail(latestDelivery.id)}
                    disabled={actionBusy}
                  >
                    Retry failed schedule email
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Assessment Decision Section */}
          <div className="card">
            <h2>Assessment admission decision</h2>
            {selectedDetail.assessmentResult && <FreeTrialFeedbackSummary result={selectedDetail.assessmentResult} />}
            {selectedDetail.status === "New" && <p className="notice info">Schedule a free trial to open the assessment form.</p>}
            {selectedDetail.status === "Free Trial Scheduled" && !trialStarted && (
              <p className="notice info">Assessment entry opens {formatSessionDate(trialStart)} (Manila).</p>
            )}
            {selectedDetail.status === "Free Trial Scheduled" && trialStarted && (
              <form className="trial-assessment-form" ref={formRef} key={selectedDetail.id} onSubmit={event => event.preventDefault()} aria-busy={actionBusy}>
                <fieldset disabled={actionBusy}>
                  <legend className="sr-only">Free Trial assessment</legend>
                  <FreeTrialFeedbackFields whiteBelt={selectedDetail.studentType === "newly-white-belt"} />
                  <label className="trial-assessment-notes" htmlFor="rejection-reason-input">Rejection notes (optional)</label>
                  <input id="rejection-reason-input" type="text" maxLength={500}
                    value={rejectionReason} onChange={event => setRejectionReason(event.target.value)} />
                  <div className="actions">
                    <button type="button" className="gold" onClick={() => reviewAssessment("approve")}>Approve registration</button>
                    <button type="button" className="secondary" onClick={() => reviewAssessment("reject")}>Reject registration</button>
                  </div>
                </fieldset>
              </form>
            )}

            {selectedDetail.status === "Free Trial Scheduled" && (
              <div className="actions">
                <button type="button" className="secondary" disabled={actionBusy || !trialEnded}
                  onClick={() => openConfirmModal("no-show",
                    `Reject ${applicantName}'s application because they did not attend? The email will include this reason and any optional rejection notes.`)}>
                  Did not attend
                </button>
                {!trialEnded && <p className="muted">Available after the assessment ends.</p>}
              </div>
            )}
            {selectedDetail.status === "Rejected" && selectedDetail.trial?.noShow && (
              <div className="notice" role="status">
                <strong>Did not attend</strong>
                {selectedDetail.trial.decisionNote && <p>{selectedDetail.trial.decisionNote}</p>}
              </div>
            )}
            {selectedDetail.status === "Approved" && (
              <div
                className="notice"
                style={{ borderLeftColor: "#14532D", background: "#E5F3E9", color: "#14532D" }}
              >
                <strong>Application Approved</strong>
                <p style={{ margin: "4px 0 0" }}>
                  This Student has already been approved and their student account is ACTIVE.
                </p>
              </div>
            )}

            {/* Decision notification retry */}
            {latestDelivery && latestDelivery.kind === "RESULT" && (
              <div
                className="notice"
                style={{
                  marginTop: "20px",
                  borderLeftColor:
                    latestDelivery.state === "FAILED" ? "var(--danger)" : "var(--gold)",
                }}
              >
                <strong>Decision notification: {latestDelivery.state}</strong>
                {latestDelivery.state === "FAILED" && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => handleRetryEmail(latestDelivery.id)}
                    disabled={actionBusy}
                    style={{ marginTop: "8px" }}
                  >
                    Retry failed decision email
                  </button>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {/* Confirmation Dialog */}
      <dialog ref={dialogRef} aria-labelledby="confirm-dialog-title" style={{ maxWidth: "480px" }}>
        <h2 id="confirm-dialog-title">Confirm administrative action</h2>
        <p style={{ lineHeight: "1.5", margin: "16px 0" }}>{modalPrompt}</p>
        {modalAction !== "schedule" && modalAction !== "no-show" && assessmentReview && <FreeTrialFeedbackSummary result={assessmentReview} />}
        <div className="actions" style={{ justifyContent: "flex-end", gap: "12px" }}>
          <button type="button" className="secondary" onClick={closeConfirmModal} disabled={actionBusy}>
            Cancel
          </button>
          <button
            type="button"
            className={modalAction === "approve" ? "gold" : undefined}
            onClick={() => {
              if (modalAction === "schedule") confirmScheduleTrial();
              if (modalAction === "approve") void confirmAssessment("APPROVE");
              if (modalAction === "reject") void confirmAssessment("REJECT");
              if (modalAction === "no-show") void confirmAssessment("REJECT", true);
            }}
            disabled={actionBusy}
          >
            {actionBusy ? (modalAction === "schedule" ? "Saving trial schedule…" : modalAction === "approve" ? "Approving account…" : "Rejecting application…") : modalAction === "schedule" ? "Schedule trial" : modalAction === "approve" ? "Approve account" : "Reject application"}
          </button>
        </div>
      </dialog>
    </>
  );
}
