import { AdminShell } from "@/components/admin/AdminShell";
import { TrialPreview } from "@/components/admin/TrialPreview";

/**
 * Admin Free Trial UI (unconnected).
 * Demonstrates schedule/decision affordances only; no mutations or email sends occur.
 */
export default function AdminFreeTrialPage(): React.JSX.Element {
  return (
    <AdminShell current="trial" basePath="/admin" heading="Free Trial" location="Free Trial">
      <TrialPreview />
    </AdminShell>
  );
}
