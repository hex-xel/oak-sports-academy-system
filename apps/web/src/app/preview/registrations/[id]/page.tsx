import { notFound } from "next/navigation";
import { AdminShell } from "@/components/admin/AdminShell";
import { DetailPreview } from "@/components/admin/DetailPreview";
import { SYNTHETIC_REGISTRATIONS } from "@/components/admin/synthetic-data";

/** Static, unconnected applicant detail UI preview. */
export default async function PreviewRegistrationDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const registration = SYNTHETIC_REGISTRATIONS.find((item) => item.id === id);
  if (!registration) notFound();

  return (
    <AdminShell
      current="detail"
      basePath="/preview"
      heading="Registration detail"
      location="Registration detail"
    >
      <DetailPreview registration={registration} basePath="/preview" />
    </AdminShell>
  );
}
