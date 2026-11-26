import { AdminShell } from "@/components/admin/AdminShell";
import { TrialPreview } from "@/components/admin/TrialPreview";

/** Static, unconnected free trial/assessment UI preview. */
export default function PreviewFreeTrialPage(): React.JSX.Element {
  return (
    <AdminShell current="trial" basePath="/preview" heading="Free Trial" location="Free Trial">
      <TrialPreview />
    </AdminShell>
  );
}
