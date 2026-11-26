import { notFound } from "next/navigation";
import { AdminShell } from "@/components/admin/AdminShell";
import { DetailPreview } from "@/components/admin/DetailPreview";
import { SYNTHETIC_REGISTRATIONS } from "@/components/admin/synthetic-data";

/**
 * Admin registration detail UI (unconnected).
 * Uses synthetic data only; real document/session/API integration is future work.
 */
export default async function AdminRegistrationDetailPage({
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
      basePath="/admin"
      heading="Registration detail"
      location="Registration detail"
    >
      <DetailPreview registration={registration} basePath="/admin" />
    </AdminShell>
  );
}
