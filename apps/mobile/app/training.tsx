import React from "react";
import { Redirect } from "expo-router";
import { useAuth } from "../lib/auth-context";
import { SessionGate } from "../features/auth/SessionGate";
import { StudentTraining } from "../features/training/TrainingScreen";

/**
 * Guard real first-enrollment Training with the existing verified Student session.
 * @returns Recovery/login redirect or an account-keyed operational Training screen.
 * @remarks Sign-out/account switch unmounts private checkout/payment memory and
 * invalidates abandoned replies. Preview state cannot grant enrollment authority.
 */
export default function TrainingScreen(): React.JSX.Element {
  const auth = useAuth();
  if (auth.status === "restoring" || auth.logoutPending || auth.logoutCleanupFailed) return <SessionGate />;
  if (auth.status !== "signedIn" || !auth.user || auth.user.role !== "STUDENT" || auth.user.status !== "ACTIVE") {
    return <Redirect href={{ pathname: "/login", params: { returnTo: "/training" } }} />;
  }
  return <StudentTraining key={auth.user.id} userId={auth.user.id} />;
}
