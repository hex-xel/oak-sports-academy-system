import { AdminRetryView } from "@/components/admin/AdminRetryView";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { callApi } from "@/lib/api";
import { extractAdminToken } from "@/lib/session";

type DueRenewalsPage = {
  items: ReadonlyArray<{
    studentId: string;
    studentName: string;
    endsAt: string;
    expired: boolean;
    exhausted: boolean;
    hasPendingPayment: boolean;
  }>;
  nextCursor: string | null;
};

const path = "/training/renewals-due";
const manila = new Intl.DateTimeFormat("en-PH", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Manila",
});

/**
 * Display a bounded page of students whose current paid package is due.
 * @param props Optional Student cursor from the preceding page.
 * @returns The queue, empty state, or safe load feedback.
 */
export default async function RenewalsDuePage({ searchParams }: {
  searchParams: Promise<{ cursor?: string | string[] }>;
}): Promise<React.JSX.Element> {
  const token = extractAdminToken((await cookies()).toString());
  if (!token) redirect("/login");

  const { cursor } = await searchParams;
  const query = new URLSearchParams({ limit: "20" });
  if (typeof cursor === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(cursor)) {
    query.set("cursor", cursor);
  }
  const result = await callApi<DueRenewalsPage>(`/api/v1/admin/training/renewals-due?${query}`, {
    method: "GET", cache: "no-store", headers: { Authorization: `Bearer ${token}` },
  }).catch(() => null);
  if (result?.status === 401) redirect("/login?expired=true");
  const page = result?.ok ? result.data : null;

  return (
    <section className="card" aria-labelledby="due-renewals">
      <h2 id="due-renewals">Students due for renewal</h2>
      {!page ? (
        <div className="notice error" role="alert"><p>{result?.status === 403 ? "Access to renewals is restricted."
          : "Due renewals could not be loaded."}</p>
          {result?.status !== 403 && <AdminRetryView label="Retry due renewals" />}</div>
      ) : page.items.length === 0 ? (
        <p>{query.has("cursor") ? "There are no more due renewals." : "No students are due for renewal."}</p>
      ) : (
        <div className="table-wrap" role="region" aria-label="Due renewal list" tabIndex={0}>
          <table>
            <thead><tr><th scope="col">Student</th><th scope="col">Package ends (Manila)</th>
              <th scope="col">Reason due</th><th scope="col">Payment</th></tr></thead>
            <tbody>{page.items.map(item => (
              <tr key={item.studentId}>
                <th scope="row">{item.studentName}</th>
                <td><time dateTime={item.endsAt}>{manila.format(new Date(item.endsAt))}</time></td>
                <td>{item.expired ? item.exhausted ? "Expired and sessions used" : "Expired" : "All sessions used"}</td>
                <td>{item.hasPendingPayment ? "Pending confirmation" : "Awaiting submission"}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {page && (query.has("cursor") || page.nextCursor) && (
        <nav className="actions" aria-label="Renewal pages">
          {query.has("cursor") && <Link className="admin-action-link secondary" href={path} prefetch={false}>First page</Link>}
          {page.nextCursor && <Link className="admin-action-link secondary"
            href={`${path}?cursor=${encodeURIComponent(page.nextCursor)}`} prefetch={false}>Next page</Link>}
        </nav>
      )}
    </section>
  );
}
