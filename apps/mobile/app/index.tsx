import React from "react";
import { Redirect } from "expo-router";
import { useAuth } from "../lib/auth-context";
import { SessionGate } from "../features/auth/SessionGate";
import { HomeSummary } from "../features/home/HomeSummary";

/**
 * Guard the real Student Home using the existing verified session lifecycle.
 * @returns Session recovery, login redirect, or an account-keyed Home summary.
 * @remarks Unmounting on sign-out/invalidation discards private component memory;
 * changing account identity creates a fresh summary and ignores abandoned replies.
 */
export default function HomeScreen(): React.JSX.Element {
  const auth = useAuth();
  if (auth.status === "restoring" || auth.logoutPending || auth.logoutCleanupFailed) {
    return <SessionGate />;
  }
  if (auth.status !== "signedIn" || !auth.user || auth.user.role !== "STUDENT" || auth.user.status !== "ACTIVE") {
    return <Redirect href={{ pathname: "/login", params: { returnTo: "/" } }} />;
  }
  return <HomeSummary key={auth.user.id} userId={auth.user.id} />;
}
