"use client";

import Link from "next/link";
import { useId, useMemo, useState } from "react";
import { SYNTHETIC_REGISTRATIONS, type RegistrationStatus } from "./synthetic-data";

/**
 * Static registrations list UI preview with client-side search/filter over
 * synthetic data only.
 */
export function RegistrationsPreview({ basePath }: { basePath: string }): React.JSX.Element {
  const searchId = useId();
  const statusId = useId();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<RegistrationStatus | "All statuses">("All statuses");

  const rows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return SYNTHETIC_REGISTRATIONS.filter((item) => {
      const matchesSearch = !query || item.name.toLowerCase().includes(query);
      const matchesStatus = status === "All statuses" || item.status === status;
      return matchesSearch && matchesStatus;
    });
  }, [search, status]);

  return (
    <section className="card">
      <h2>Student registrations</h2>
      <div className="fields">
        <div>
          <label htmlFor={searchId}>Search by name</label>
          <input
            id={searchId}
            type="search"
            placeholder="Student name"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <div>
          <label htmlFor={statusId}>Status</label>
          <select
            id={statusId}
            value={status}
            onChange={(event) => setStatus(event.target.value as RegistrationStatus | "All statuses")}
          >
            <option>All statuses</option>
            <option>New</option>
            <option>Free Trial Scheduled</option>
            <option>Approved</option>
            <option>Rejected</option>
            <option>Enrolled</option>
          </select>
        </div>
      </div>
      <p role="status">
        {rows.length} registration{rows.length === 1 ? "" : "s"} · synthetic preview
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Student type</th>
              <th>Submitted</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>{row.name}</td>
                <td>{row.studentType}</td>
                <td>{row.submitted}</td>
                <td>
                  <span className="badge">{row.status}</span>
                </td>
                <td>
                  <Link href={`${basePath}/registrations/${row.id}`}>Review {row.name}</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 ? (
        <p>No registrations match these filters. Clear the search or choose another status.</p>
      ) : null}
      <details>
        <summary>List states</summary>
        <p>
          Loading: “Loading registrations…” while keeping navigation usable. Empty database:
          “No registrations yet.” Timeout/offline: safe retry with filters retained.
          Pagination is required when production results exceed the server page limit.
        </p>
      </details>
    </section>
  );
}
