import { notFound } from "next/navigation";
import { StudentDirectoryDetail } from "@/components/admin/students/StudentsDirectory";

/**
 * Renders one read-only Student summary inside the verified Admin layout.
 * @param props Next route parameters with the Student UUID.
 * @returns The account-keyed detail view. Invalid IDs use the framework 404 page.
 */
export default async function StudentDetailPage({ params }: {
  params: Promise<{ id: string }>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) notFound();
  return <StudentDirectoryDetail key={id} studentId={id} />;
}
