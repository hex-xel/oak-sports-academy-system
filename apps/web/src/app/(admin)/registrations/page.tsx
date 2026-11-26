import Link from "next/link";
import { RegistrationsManager } from "@/components/admin/RegistrationsManager";

/**
 * Administrator Registrations Review Screen.
 *
 * Responsibilities:
 * - Lists submitted student registration applications with server-enforced RLS projection.
 * - Allows searching by first, middle, or last name and status filtering.
 * - Displays truthful status badges and direct links to full applicant detail views.
 */
export default async function RegistrationsPage({ searchParams }: {
  searchParams: Promise<{ status?: string | string[] }>;
}): Promise<React.JSX.Element> {
  const { status } = await searchParams;
  const initialStatus = status === "NEW" || status === "APPROVED" ? status : "";
  return (
    <>
      <div className="top-bar">
        <div>
          <small>Administrator / Registrations</small>
          <h1>Registrations</h1>
        </div>
        {process.env.NODE_ENV === "development" ? (
          <Link className="admin-action-link secondary" href="/registrations/retention-rehearsal" prefetch={false}>
            Retention cleanup
          </Link>
        ) : <span className="badge">Administrator</span>}
      </div>

      <RegistrationsManager key={initialStatus} initialStatus={initialStatus} />
    </>
  );
}
