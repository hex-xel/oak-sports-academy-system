import { AdminRetryView } from "@/components/admin/AdminRetryView";
import Link from "next/link";
import { ReviewApplication } from "./ReviewApplication";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { callApi } from "@/lib/api";
import { extractAdminToken } from "@/lib/session";

type ApplicationsPage = {
  items: ReadonlyArray<{
    id: string;
    studentName: string;
    studentType: "NEW_WHITE_BELT" | "EXPERIENCED";
    submittedAt: string;
  }>;
  nextCursor: string | null;
};

const path = "/training/belt-evaluations";
const manila = new Intl.DateTimeFormat("en-PH", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Manila",
});

/**
 * Show the pending belt evaluation queue using the protected Admin API.
 * @param props Optional application cursor from the preceding page.
 * @returns A paginated queue or recoverable load feedback.
 */
export default async function BeltEvaluationsPage({ searchParams }: {
  searchParams: Promise<{ cursor?: string | string[] }>;
}): Promise<React.JSX.Element> {
  const token = extractAdminToken((await cookies()).toString());
  if (!token) redirect("/login");

  const { cursor } = await searchParams;
  const query = new URLSearchParams({ limit: "20" });
  if (typeof cursor === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(cursor)) {
    query.set("cursor", cursor);
  }
  const result = await callApi<ApplicationsPage>(`/api/v1/admin/training/belt-evaluation-applications?${query}`, {
    method: "GET", cache: "no-store", headers: { Authorization: `Bearer ${token}` },
  }).catch(() => null);
  if (result?.status === 401) redirect("/login?expired=true");
  const page = result?.ok ? result.data : null;

  return (
      <section className="card" aria-labelledby="pending-belt-applications">
        <h2 id="pending-belt-applications">Pending belt evaluation applications</h2>
        {!page ? (
          <div className="notice error" role="alert">
            <p>{result?.status === 403 ? "Access to belt applications is restricted."
              : "Belt applications could not be loaded."}</p>
            {result?.status !== 403 && <AdminRetryView label="Retry belt applications" />}
          </div>
        ) : page.items.length === 0 ? (
          <p>{query.has("cursor") ? "There are no more pending applications." : "No pending belt evaluation applications."}</p>
        ) : (
          <div className="table-wrap" role="region" aria-label="Belt application list" tabIndex={0}>
            <table className="belt-application-table">
              <thead><tr><th scope="col">Student</th><th scope="col">Student type</th><th scope="col">Submitted (Manila)</th><th scope="col">Action</th></tr></thead>
              <tbody>{page.items.map(item => (
                <tr key={item.id}>
                  <th scope="row">{item.studentName}</th>
                  <td>{item.studentType === "EXPERIENCED" ? "Experienced" : "Newly White Belt"}</td>
                  <td><time dateTime={item.submittedAt}>{manila.format(new Date(item.submittedAt))}</time></td>
                  <td><ReviewApplication id={item.id} studentName={item.studentName} /></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {page && (query.has("cursor") || page.nextCursor) && (
          <nav className="actions" aria-label="Application pages">
            {query.has("cursor") && <Link className="admin-action-link secondary" href={path} prefetch={false}>First page</Link>}
            {page.nextCursor && <Link className="admin-action-link secondary" href={`${path}?cursor=${encodeURIComponent(page.nextCursor)}`} prefetch={false}>Next page</Link>}
          </nav>
        )}
      </section>
  );
}
