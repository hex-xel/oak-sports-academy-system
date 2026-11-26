import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getAdminSession } from "@/lib/session";
import { AttendanceManager } from "@/components/admin/attendance/AttendanceManager";
import { attendanceToday } from "@/components/admin/attendance/attendance-client";

/**
 * Render account-keyed Attendance inside the existing verified Admin/official-crest layout.
 * @returns Real-data roster interface for the current verified Admin; redirects invalid sessions to sign-in.
 * @remarks Session checks are background reads. No private data or operation is persisted in browser storage.
 */
export default async function AttendancePage(): Promise<React.JSX.Element> {
  const session = await getAdminSession((await cookies()).toString());
  if (!session) redirect("/login");
  return <AttendanceManager key={session.user.id} userId={session.user.id} initialDate={attendanceToday()} />;
}
