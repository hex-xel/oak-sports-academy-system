import React from "react";
import { Redirect } from "expo-router";
import { useAuth } from "../../lib/auth-context";
import { SessionGate } from "../../features/auth/SessionGate";
import { StudentProfile } from "../../features/profile/ProfileScreen";

/**
 * Gate the minimal Profile menu using the existing verified Student session lifecycle.
 * @returns Session recovery, exact Profile login return, or account-keyed menu.
 * @remarks Restoring/logout/failed cleanup hide identity; no role, profile or progress authority is inferred.
 */
export default function ProfileRoute(): React.JSX.Element {
  const auth = useAuth();
  if (auth.status === "restoring" || auth.logoutPending || auth.logoutCleanupFailed) return <SessionGate />;
  if (auth.status !== "signedIn" || !auth.user || auth.user.role !== "STUDENT" || auth.user.status !== "ACTIVE") {
    return <Redirect href={{ pathname: "/login", params: { returnTo: auth.explicitlySignedOut ? "/" : "/profile" } }} />;
  }
  return <StudentProfile key={auth.user.id} user={auth.user} />;
}
