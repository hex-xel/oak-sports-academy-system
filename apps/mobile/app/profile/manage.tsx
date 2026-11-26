import { Redirect } from "expo-router";
import { SessionGate } from "../../features/auth/SessionGate";
import { ProfileManagement } from "../../features/profile/ProfileManagement";
import { useAuth } from "../../lib/auth-context";

/**
 * Opens Profile Management for an active Student and remounts private state on account changes.
 * @returns Session recovery, sign-in redirect or the Student's own profile screen.
 */
export default function ManageProfileRoute(): React.JSX.Element {
  const auth = useAuth();
  if (auth.status === "restoring" || auth.logoutPending || auth.logoutCleanupFailed) return <SessionGate />;
  if (auth.status !== "signedIn" || auth.user?.role !== "STUDENT" || auth.user.status !== "ACTIVE") {
    return <Redirect href={{ pathname: "/login", params: { returnTo: auth.explicitlySignedOut ? "/" : "/profile/manage" } }} />;
  }
  return <ProfileManagement key={auth.user.id} studentId={auth.user.id} />;
}
