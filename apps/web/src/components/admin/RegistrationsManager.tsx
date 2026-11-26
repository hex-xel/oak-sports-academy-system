"use client";

import { AdminProgress } from "@/components/admin/AdminProgress";
import { adminFetch } from "../../lib/admin-fetch";

import { useEffect, useState, useId, useCallback } from "react";
import Link from "next/link";
import type { AdminRegistrationListItem } from "@shared/index";

/**
 * Format ISO submittedAt string into human-readable Manila date.
 */
function formatDate(isoString: string): string {
  try {
    return new Intl.DateTimeFormat("en-PH", {
      timeZone: "Asia/Manila",
      day: "numeric",
      month: "short",
      year: "numeric",
    }).format(new Date(isoString));
  } catch {
    return isoString;
  }
}

const enrollmentDeadlineFormat = new Intl.DateTimeFormat("en-PH", {
  timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short",
});

/**
 * Format student type enum into human-readable label.
 */
function formatStudentType(type: string): string {
  if (type === "newly-white-belt" || type === "NEW_WHITE_BELT") return "New White Belt";
  if (type === "experienced" || type === "EXPERIENCED") return "Experienced";
  return type;
}

/**
 * Render visual status badge matching sticker-sheet palette.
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

/**
 * Interactive registrations list manager.
 * Supports search by applicant name, status filtering, bounded pagination,
 * and comprehensive loading / empty / error / recovery states.
 */
export function RegistrationsManager({ initialStatus = "" }: {
  initialStatus?: "" | "NEW" | "APPROVED";
} = {}): React.JSX.Element {
  const searchId = useId();
  const statusId = useId();

  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [status, setStatus] = useState<string>(initialStatus);

  const [items, setItems] = useState<AdminRegistrationListItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [accessError, setAccessError] = useState<401 | 403 | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  /**
   * Fetch registrations from the same-origin BFF endpoint (/api/admin/registrations).
   */
  const fetchRegistrations = useCallback(
    async (cursor?: string, signal?: AbortSignal) => {
      if (cursor) {
        setLoadingMore(true);
      } else {
        setLoading(true);
        setErrorMessage(null);
      }

      const params = new URLSearchParams();
      if (appliedSearch) params.set("search", appliedSearch);
      if (status === "EXPIRED") params.set("enrollmentQueue", "expired");
      else if (status) params.set("status", status);
      if (cursor) params.set("cursor", cursor);
      params.set("limit", "20");

      try {
        const response = await adminFetch(`/api/admin/registrations?${params.toString()}`, { signal: signal ?? null });
        const code = response.status;
        if (code === 401 || code === 403) {
          if (!signal?.aborted) {
            setItems([]);
            setNextCursor(null);
            setAccessError(code);
            setErrorMessage(code === 401 ? "Your session has ended. Sign in again to continue."
              : "This account does not have access to registrations.");
          }
          return;
        }
        if (response.status === 429) {
          if (!signal?.aborted) setErrorMessage("Too many requests. Wait before retrying.");
          return;
        }
        if (!response.ok) {
          if (!signal?.aborted) setErrorMessage("Could not load registrations. Try again shortly.");
          return;
        }
        const data = (await response.json()) as {
          items: AdminRegistrationListItem[];
          nextCursor: string | null;
        };

        if (signal?.aborted) return;
        setAccessError(null);
        if (cursor) {
          setItems((prev) => [...prev, ...data.items]);
        } else {
          setItems(data.items);
        }
        setNextCursor(data.nextCursor);
      } catch {
        if (!signal?.aborted) setErrorMessage("Could not load registrations. Check your connection and try again.");
      } finally {
        if (!signal?.aborted) { setLoading(false); setLoadingMore(false); }
      }
    },
    [appliedSearch, status],
  );

  useEffect(() => {
    const controller = new AbortController();
    void fetchRegistrations(undefined, controller.signal);
    return () => controller.abort();
  }, [fetchRegistrations]);

  return (
    <div className="card">
      <h2>Student registrations</h2>
      {!accessError && <form onSubmit={event => {
        event.preventDefault();
        if (accessError) return;
        const value = search.trim();
        if (value !== appliedSearch) setAppliedSearch(value);
        else if (errorMessage) void fetchRegistrations();
      }}>
      <div className="fields">
        <div>
          <label htmlFor={searchId}>Search by name</label>
          <input
            id={searchId}
            type="search"
            placeholder="Student name"
            maxLength={80}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div>
          <label htmlFor={statusId}>Status</label>
          <select
            id={statusId}
            value={status}
            disabled={loadingMore}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">All statuses</option>
            <option value="NEW">New</option>
            <option value="FREE_TRIAL_SCHEDULED">Free Trial Scheduled</option>
            <option value="APPROVED">Approved</option>
            <option value="EXPIRED">Expired enrollment</option>
            <option value="REJECTED">Rejected</option>
            <option value="ENROLLED">Enrolled</option>
          </select>
        </div>
      </div>
      <div className="actions">
        <button type="submit" disabled={loading || loadingMore}>Search</button>
        <button type="button" className="secondary" disabled={loading || loadingMore || (!search && !appliedSearch && !status)}
          onClick={() => { setSearch(""); setAppliedSearch(""); setStatus(""); }}>Clear filters</button>
      </div>
      </form>}

      {loading && (
        <div style={{ padding: "24px 0", textAlign: "center" }}>
          <AdminProgress label="Loading registrations…" />
        </div>
      )}

      {errorMessage && !loading && (
        <div
          role="alert"
          className="notice error"
        >
          <p>{errorMessage}</p>
          {accessError === 401 ? <Link href="/login" className="admin-action-link secondary">Sign in again</Link> : !accessError && <button
            type="button"
            className="secondary"
            onClick={() => fetchRegistrations()}
            style={{ marginTop: "8px" }}
          >
            Retry
          </button>}
        </div>
      )}

      {!loading && !errorMessage && items.length === 0 && (
        <div role="status" style={{ padding: "32px 0", textAlign: "center" }}>
          {!appliedSearch && !status ? (
            <p className="muted">No registrations yet.</p>
          ) : (
            <p className="muted">
              No registrations match these filters. Clear the search or choose another status.
            </p>
          )}
        </div>
      )}

      {!loading && !errorMessage && items.length > 0 && (
        <>
          <p id="results" role="status" className="muted" style={{ margin: "16px 0 8px" }}>
            {items.length} registration{items.length === 1 ? "" : "s"} shown
          </p>
          <div className="table-wrap" role="region" aria-label="Registrations; scroll horizontally on small screens" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Student type</th>
                  <th scope="col">Submitted</th>
                  <th scope="col">Status</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <strong>{item.applicantName}</strong>
                      <small style={{ display: "block", color: "var(--muted)" }}>
                        {item.email}
                      </small>
                    </td>
                    <td>{formatStudentType(item.studentType)}</td>
                    <td>{formatDate(item.submittedAt)}</td>
                    <td>
                      {renderStatusBadge(item.status)}
                      {status === "EXPIRED" && <div className="muted">Enrollment deadline passed</div>}
                      {status !== "EXPIRED" && item.enrollmentDaysLeft !== undefined && (
                        <div className="muted">
                          {item.enrollmentDaysLeft} {item.enrollmentDaysLeft === 1 ? "day" : "days"} left to enroll
                        </div>
                      )}
                      {item.enrollmentDeadlineAt && (
                        <div className="muted">
                          Payment deadline{" "}
                          <time dateTime={item.enrollmentDeadlineAt}>
                            {enrollmentDeadlineFormat.format(new Date(item.enrollmentDeadlineAt))}
                          </time>{" "}(Manila)
                        </div>
                      )}
                    </td>
                    <td>
                      <Link
                        href={`/registrations/${item.id}`}
                        style={{ fontWeight: 600, textDecoration: "underline" }}
                      >
                        Review {item.applicantName}
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {nextCursor && (
            <div style={{ marginTop: "24px", textAlign: "center" }}>
              <button
                type="button"
                className="secondary"
                disabled={loadingMore}
                onClick={() => fetchRegistrations(nextCursor)}
              >
                {loadingMore ? <><span className="admin-progress-spinner" aria-hidden="true" /> Loading more…</> : "Load more registrations"}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
