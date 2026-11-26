import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getAdminSession } from "@/lib/session";
import { AbsenceReviewManager } from "@/components/admin/attendance/AbsenceReviewManager";

/** Render private absence review for the verified Admin; invalid sessions redirect to sign-in. */
export default async function AbsenceReviewPage(): Promise<React.JSX.Element> {
  const session = await getAdminSession((await cookies()).toString());
  if (!session) redirect("/login");
  return <AbsenceReviewManager key={session.user.id} userId={session.user.id} />;
}
