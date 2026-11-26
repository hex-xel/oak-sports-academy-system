"use client";

import { adminFetch } from "../../lib/admin-fetch";

import { RegistrationIdentityCorrection } from "./RegistrationIdentityCorrection";
import { AdminProgress } from "./AdminProgress";

import { useEffect, useState, useCallback, useRef } from "react";
import Link from "next/link";
import type { AdminRegistrationDetail } from "@shared/index";

/**
 * Format date string into human-readable Manila date.
 */
function formatDate(dateStr: string | null | undefined): string {
  if (!dateStr) return "—";
  try {
    return new Intl.DateTimeFormat("en-PH", {
      timeZone: "Asia/Manila",
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(new Date(dateStr));
  } catch {
    return dateStr;
  }
}

/**
 * Visual badge for application status.
 */
function renderStatusBadge(status: string): React.JSX.Element {
  switch (status) {
    case "New":
      return <span className="badge">New</span>;
    case "Free Trial Scheduled":
      return (
        <span className="badge" style={{ background: "#F5E8C7", color: "#55430B" }}>
          Free Trial Scheduled
        </span>
      );
    case "Approved":
      return (
        <span className="badge" style={{ background: "#E5F3E9", color: "#14532D" }}>
          Approved
        </span>
      );
    case "Rejected":
      return (
        <span className="badge" style={{ background: "#FEE2E2", color: "#991B1B" }}>
          Rejected
        </span>
      );
    case "Enrolled":
      return (
        <span className="badge" style={{ background: "#E0E7FF", color: "#3730A3" }}>
          Enrolled
        </span>
      );
    default:
      return <span className="badge">{status}</span>;
  }
}

interface RegistrationDetailManagerProps {
  applicationId: string;
}

export function RegistrationDetailManager({
  applicationId,
}: RegistrationDetailManagerProps): React.JSX.Element {
  const [detail, setDetail] = useState<AdminRegistrationDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Private document viewing modal state
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [activeDocName, setActiveDocName] = useState<string | null>(null);
  const [signedUrl, setSignedUrl] = useState<string | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const fetchDetail = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const response = await adminFetch(`/api/admin/registrations/${applicationId}`);
      if (response.status === 403 || response.status === 404) {
        setErrorMessage("Registration application not found or unauthorized.");
        return;
      }
      if (!response.ok) {
        throw new Error("Failed to load registration details.");
      }
      const data = (await response.json()) as AdminRegistrationDetail;
      setDetail(data);
    } catch {
      setErrorMessage("Could not load registration details. Please check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }, [applicationId]);

  useEffect(() => {
    fetchDetail();
  }, [fetchDetail]);

  /**
   * Request short-lived signed URL for an attached document.
   */
  async function handleViewDocument(documentId: string, label: string): Promise<void> {
    setActiveDocId(documentId);
    setActiveDocName(label);
    setSignedUrl(null);
    setDocError(null);
    setDocLoading(true);
    if (!dialogRef.current?.open) dialogRef.current?.showModal();

    try {
      const response = await adminFetch(
        `/api/admin/registrations/${applicationId}/documents/${documentId}`,
      );
      if (!response.ok) {
        throw new Error("Document link expired or inaccessible.");
      }
      const data = (await response.json()) as { signedUrl: string; expiresInSeconds: number };
      setSignedUrl(data.signedUrl);
    } catch {
      setDocError("Private document is temporarily unavailable. Check permissions and try again.");
    } finally {
      setDocLoading(false);
    }
  }

  function handleCloseDialog(): void {
    dialogRef.current?.close();
    setSignedUrl(null);
    setActiveDocName(null);
    setActiveDocId(null);
    setDocError(null);
  }

  if (loading) {
    return (
      <div className="card" style={{ padding: "40px 24px", textAlign: "center" }}>
        <AdminProgress label="Loading registration details…" />
      </div>
    );
  }

  if (errorMessage || !detail) {
    return (
      <div className="card">
        <div
          role="alert"
          className="notice error"
        >
          <p>{errorMessage || "Application not found."}</p>
          <button type="button" className="secondary" onClick={fetchDetail} style={{ marginTop: "8px" }}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  const { profile, account, documents, consents, status, studentType } = detail;
  const fullName = [profile.firstName, profile.middleName, profile.surname]
    .filter(Boolean)
    .join(" ");

  const photoDoc = documents.find((d) => d.slot === "photo2x2");
  const validIdDoc = documents.find((d) => d.slot === "validId");
  const validIdBackDoc = documents.find((d) => d.slot === "validIdBack");

  return (
    <>

      {/* Header Summary */}
      <div className="card">
        <div className="top-bar" style={{ marginBottom: "16px" }}>
          <h2>{fullName}</h2>
          {renderStatusBadge(status)}
        </div>
        <dl>
          <dt>Student type</dt>
          <dd>
            {studentType === "newly-white-belt" ? "New White Belt" : "Experienced"}
          </dd>
          <dt>Email</dt>
          <dd>
            {account.email} {account.emailVerifiedAt ? "· Verified" : "· Pending verification"}
          </dd>
          <dt>Submitted at</dt>
          <dd>{formatDate(detail.submittedAt)}</dd>
        </dl>
      </div>

      {/* Personal Information */}
      <div className="card">
        <h2>Personal information</h2>
        <dl>
          <dt>Full name</dt>
          <dd>{fullName}</dd>
          <dt>Date of birth / age</dt>
          <dd>
            {formatDate(profile.dateOfBirth)} · {profile.ageAtSubmission} years old at submission
          </dd>
          <dt>Gender</dt>
          <dd style={{ textTransform: "capitalize" }}>{profile.gender}</dd>
        </dl>
        <RegistrationIdentityCorrection key={applicationId} applicationId={applicationId} profile={profile} onSaved={setDetail} />
      </div>

      {/* Contact Information */}
      <div className="card">
        <h2>Contact information</h2>
        <dl>
          <dt>Mobile number</dt>
          <dd>{profile.mobile}</dd>
          <dt>Address</dt>
          <dd>
            {[profile.houseAndLot, profile.barangay, profile.municipality, profile.province]
              .filter(Boolean)
              .join(", ")}
          </dd>
        </dl>
      </div>

      {/* Parent / Guardian Information (Conditional) */}
      {profile.guardian && (
        <div className="card">
          <h2>Parent / guardian information</h2>
          <dl>
            <dt>Name / relationship</dt>
            <dd>
              {profile.guardian.name} · {profile.guardian.relationship}
            </dd>
            <dt>Occupation</dt>
            <dd>{profile.guardian.occupation || "—"}</dd>
            <dt>Contact number</dt>
            <dd>{profile.guardian.contact}</dd>
          </dl>
          <p className="muted" style={{ fontSize: "14px", marginTop: "12px" }}>
            Shown for minor Student. No separate guardian login required.
          </p>
        </div>
      )}

      {/* Photo & Identification */}
      <div className="card">
        <h2>Photo &amp; identification</h2>
        <div className="fields">
          <div className="doc">
            <h3>2×2 ID Photo</h3>
            <p className="muted">Private document slot</p>
            {photoDoc ? (
              <button
                type="button"
                className="secondary"
                onClick={() => handleViewDocument(photoDoc.id, "2×2 ID Photo")}
              >
                View photo
              </button>
            ) : (
              <span className="muted">Not attached</span>
            )}
          </div>

          <div className="doc">
            <h3>Valid ID ({profile.validIdType || "Official ID"})</h3>
            <p className="muted">Private document slot</p>
            {validIdDoc ? (
              <button
                type="button"
                className="secondary"
                onClick={() => handleViewDocument(validIdDoc.id, `Valid ID (${profile.validIdType})`)}
              >
                View ID front
              </button>
            ) : (
              <span className="muted">Not attached</span>
            )}
          </div>
        </div>
        <div className="doc">
          <h3>Valid ID back</h3>
          {validIdBackDoc ? (
            <button type="button" className="secondary"
              onClick={() => handleViewDocument(validIdBackDoc.id, "Valid ID back")}>
              View ID back
            </button>
          ) : <span className="muted">No back image attached</span>}
        </div>
        <p className="muted" style={{ fontSize: "14px", marginTop: "16px" }}>
          Document viewing requires server authorization and issues short-lived 60-second links.
        </p>
      </div>

      {/* Agreements */}
      <div className="card">
        <h2>Agreements &amp; Consents</h2>
        <dl>
          <dt>Waiver accepted</dt>
          <dd>{consents[0]?.waiver ? "Yes" : "No"}</dd>
          <dt>Fitness declaration</dt>
          <dd>{consents[0]?.fitness ? "Yes" : "No"}</dd>
          <dt>Terms / privacy</dt>
          <dd>
            {consents[0]?.terms ? "Yes" : "No"} · Policy version: {consents[0]?.policyVersion || "registration-2026-11-06"}
          </dd>
        </dl>
        <div className="actions" style={{ marginTop: "24px" }}>
          <Link
            href={`/free-trial?id=${detail.id}`}
            style={{
              display: "inline-block",
              padding: "10px 20px",
              background: "var(--forest)",
              color: "white",
              borderRadius: "8px",
              textDecoration: "none",
              fontWeight: 600,
            }}
          >
            {status === "New" ? "Set Free Trial →" : "View Free Trial & Assessment →"}
          </Link>
        </div>
      </div>

      {/* Private Document Viewing Modal */}
      <dialog ref={dialogRef} aria-labelledby="doc-modal-title" style={{ maxWidth: "600px", width: "90%" }}>
        <h2 id="doc-modal-title">{activeDocName || "Private document"}</h2>
        <AdminProgress label={docLoading ? "Preparing the private document view…" : ""} />
        {docError && (
          <div role="alert" className="notice error">
            <p>{docError}</p>
            {activeDocId && <button type="button" className="secondary" disabled={docLoading}
              onClick={() => void handleViewDocument(activeDocId, activeDocName ?? "Private document")}>Retry preview</button>}
          </div>
        )}
        {signedUrl && (
          <div>
            <p className="muted" style={{ fontSize: "14px", marginBottom: "12px" }}>
              Link valid for 60 seconds. Image preview:
            </p>
            <div style={{ textAlign: "center", marginBottom: "16px", background: "#f3f4f6", padding: "12px", borderRadius: "8px" }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={signedUrl}
                onError={() => { setSignedUrl(null); setDocError("The image preview could not be loaded."); }}
                alt={activeDocName || "Private document preview"}
                style={{ maxHeight: "360px", maxWidth: "100%", objectFit: "contain", borderRadius: "4px" }}
              />
            </div>
            <p style={{ textAlign: "center" }}>
              <a href={signedUrl} target="_blank" rel="noopener noreferrer" style={{ fontWeight: 600 }}>
                Open original in new window ↗
              </a>
            </p>
          </div>
        )}
        <div className="actions" style={{ justifyContent: "flex-end", marginTop: "24px" }}>
          <button type="button" className="secondary" onClick={handleCloseDialog}>
            Close
          </button>
        </div>
      </dialog>
    </>
  );
}
