import { Redirect, useRouter } from "expo-router";
import { SessionGate } from "../../features/auth/SessionGate";
import { StudentTraining } from "../../features/training/TrainingScreen";
import { useAuth } from "../../lib/auth-context";

/** Open the existing own-account payment history from Profile. */
export default function ProfilePayments(): React.JSX.Element {
  const auth = useAuth();
  const router = useRouter();
  if (auth.status === "restoring" || auth.logoutPending || auth.logoutCleanupFailed) return <SessionGate />;
  if (auth.status !== "signedIn" || auth.user?.role !== "STUDENT" || auth.user.status !== "ACTIVE") {
    return <Redirect href="/login" />;
  }
  return <StudentTraining key={auth.user.id} userId={auth.user.id} onCloseHistory={() => router.dismissTo("/profile")} />;
}
