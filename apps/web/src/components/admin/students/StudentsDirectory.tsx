"use client";

import { AdminProgress } from "@/components/admin/AdminProgress";
import { adminFetch } from "../../../lib/admin-fetch";

import Link from "next/link";
import { AdminBackLink } from "@/components/admin/AdminBackLink";
import { useEffect, useState, type FormEvent } from "react";
import type { AdminStudentPage, AdminStudentSummary } from "@shared/admin-students";

type ReadState<T> =
  | { status: "loading" }
  | { status: "error"; kind: "session" | "permission" | "unavailable" }
  | { status: "loaded"; value: T };

function useDirectoryRead<T>(path: string) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    path: string; attempt: number; state: ReadState<T>;
  }>();

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timer = window.setTimeout(() => controller.abort(), 15_000);
    const publish = (state: ReadState<T>) => {
      if (active) setResult({ path, attempt, state });
    };
    void (async () => {
      try {
        const response = await adminFetch(path, { signal: controller.signal, cache: "no-store", credentials: "same-origin" });
        if (response.status === 401 || response.status === 403) {
          publish({ status: "error", kind: response.status === 401 ? "session" : "permission" });
          return;
        }
        if (!response.ok) throw new Error("Directory request failed");
        publish({ status: "loaded", value: await response.json() as T });
      } catch {
        publish({ status: "error", kind: "unavailable" });
      } finally {
        window.clearTimeout(timer);
      }
    })();
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [path, attempt]);

  const state: ReadState<T> = result?.path === path && result.attempt === attempt
    ? result.state : { status: "loading" };
  return { state, retry: () => setAttempt(previous => previous + 1) };
}

function ReadFeedback({ state, retry }: {
  state: ReadState<unknown>; retry: () => void;
}) {
  if (state.status === "loading") return <AdminProgress label="Loading student records…" />;
  if (state.status !== "error") return null;
  if (state.kind === "session") return <><p role="alert">Your session ended.</p><a href="/login">Sign in again</a></>;
  if (state.kind === "permission") return <p className="notice error" role="alert">This account cannot access student records.</p>;
  return <div className="notice error" role="alert"><p>Student records could not be loaded.</p><button type="button" className="secondary" onClick={retry}>Retry student records</button></div>;
}

const typeLabels = { NEW_WHITE_BELT: "New white belt", EXPERIENCED: "Experienced" } as const;
const packageLabels: Record<string, string> = {
  MODULE_1_GROUP: "Module 1 Group",
  EXPERIENCED_GROUP_UNIFORM: "Experienced Group with uniform",
  EXPERIENCED_GROUP_NO_UNIFORM: "Experienced Group without uniform",
  MODULE_1_GROUP_RENEWAL: "Module 1 Group renewal",
  MODULE_2_GROUP_RENEWAL: "Module 2 Group renewal",
  EXPERIENCED_GROUP_RENEWAL: "Experienced Group renewal",
};

function PackageName({ value }: { value: AdminStudentSummary["package"] }) {
  if (!value) return <>No package on file</>;
  return <>{packageLabels[value.offerCode] ?? value.offerCode}
    {value.status === "expired" && " (expired)"}
    {value.status === "not-started" && " (not started)"}
  </>;
}

/**
 * Shows enrolled Students with explicit name search, type filter and bounded paging.
 * @returns A read-only directory using the same-origin authenticated proxy.
 */
export function StudentsDirectory(): React.JSX.Element {
  const [search, setSearch] = useState("");
  const [type, setType] = useState("");
  const [filters, setFilters] = useState({ search: "", type: "" });
  const [cursors, setCursors] = useState<string[]>([]);
  const query = new URLSearchParams({ limit: "20" });
  if (filters.search) query.set("search", filters.search);
  if (filters.type) query.set("type", filters.type);
  const cursor = cursors.at(-1);
  if (cursor) query.set("cursor", cursor);
  const { state, retry } = useDirectoryRead<AdminStudentPage>(`/api/admin/students?${query}`);
  const page = state.status === "loaded" ? state.value : null;
  const nextCursor = page?.nextCursor;

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFilters({ search: search.trim(), type });
    setCursors([]);
  }

  return (
    <>
      <div className="top-bar">
        <h1>Students</h1>
        <Link className="admin-action-link secondary" href="/students/churn-risk" prefetch={false}>Churn Risk</Link>
      </div>
      <section className="card" aria-label="Student directory">
        <form onSubmit={applyFilters}>
          <div className="fields">
            <label>Student name<input type="search" value={search} maxLength={80}
              onChange={event => setSearch(event.target.value)} /></label>
            <label>Student type<select value={type} onChange={event => setType(event.target.value)}>
              <option value="">All types</option>
              <option value="NEW_WHITE_BELT">New white belt</option>
              <option value="EXPERIENCED">Experienced</option>
            </select></label>
          </div>
          <div className="actions">
            <button type="submit">Search</button>
            <button type="button" className="secondary" disabled={!search && !type && !filters.search && !filters.type}
              onClick={() => {
                setSearch(""); setType(""); setFilters({ search: "", type: "" }); setCursors([]);
              }}>Clear filters</button>
          </div>
        </form>
        <ReadFeedback state={state} retry={retry} />
        {page && (page.items.length > 0 ? (
          <div className="table-wrap" role="region" aria-label="Enrolled Student results" tabIndex={0}>
            <table>
              <thead><tr><th scope="col">Student</th><th scope="col">Type</th><th scope="col">Recorded belt</th>
                <th scope="col">Current package</th><th scope="col">Sessions remaining</th></tr></thead>
              <tbody>{page.items.map(student => (
                <tr key={student.studentId}>
                  <th scope="row"><Link href={`/students/${student.studentId}`}>{student.name}</Link></th>
                  <td>{typeLabels[student.studentType]}</td><td>{student.belt ?? "Not recorded"}</td>
                  <td><PackageName value={student.package} /></td>
                  <td>{student.package?.remainingSessions ?? "—"}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        ) : <p role="status">{filters.search || filters.type ? "No enrolled students match these filters." : "No enrolled students found."}</p>)}
        {(cursor || nextCursor) && <nav className="actions student-directory-pagination" aria-label="Student directory pagination">
          <button type="button" className="secondary" disabled={!cursor || state.status === "loading"}
            onClick={() => setCursors(previous => previous.slice(0, -1))}>Previous page</button>
          <span role="status">Page {cursors.length + 1}</span>
          <button type="button" className="secondary" disabled={!nextCursor}
            onClick={() => { if (nextCursor) setCursors(previous => [...previous, nextCursor]); }}>Next page</button>
        </nav>}
      </section>
    </>
  );
}

/**
 * Renders the selected Student summary and links to existing authorized Admin workflows.
 * @param props Student UUID from the protected route.
 * @returns Read-only details with loading, unavailable and permission states.
 */
export function StudentDirectoryDetail({ studentId }: { studentId: string }): React.JSX.Element {
  const { state, retry } = useDirectoryRead<{ student: AdminStudentSummary | null }>(`/api/admin/students/${studentId}`);
  const student = state.status === "loaded" ? state.value.student : null;
  return (
    <>
      <AdminBackLink href="/students">Back to Students</AdminBackLink>
      <h1>{student?.name ?? "Student details"}</h1>
      <section className="card" aria-label="Student summary">
        <ReadFeedback state={state} retry={retry} />
        {state.status === "loaded" && !student && <p role="status">No enrolled Student record was found.</p>}
        {student && <>
          <dl>
            <dt>Student type</dt><dd>{typeLabels[student.studentType]}</dd>
            <dt>Recorded belt</dt><dd>{student.belt ?? "Not recorded"}</dd>
            {student.promotedAt && <><dt>Promotion date</dt><dd>{new Intl.DateTimeFormat("en-PH", {
              dateStyle: "long", timeZone: "Asia/Manila",
            }).format(new Date(student.promotedAt))}</dd></>}
            <dt>Current package</dt><dd><PackageName value={student.package} /></dd>
            <dt>Sessions remaining</dt><dd>{student.package?.remainingSessions ?? "—"}</dd>
          </dl>
          <nav className="actions" aria-label="Student workflows">
            <Link className="admin-action-link" href={`/registrations/${student.registrationId}`}>Registration &amp; documents</Link>
            <Link className="admin-action-link secondary" href="/training">Training</Link>
            <Link className="admin-action-link secondary" href="/attendance">Attendance</Link>
            <Link className="admin-action-link secondary" href="/payments">Payments</Link>
          </nav>
        </>}
      </section>
    </>
  );
}
