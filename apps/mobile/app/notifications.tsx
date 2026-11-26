import React from "react";
import { Redirect } from "expo-router";
import { useAuth } from "../lib/auth-context";
import { SessionGate } from "../features/auth/SessionGate";
import { PaymentNotifications } from "../features/notifications/PaymentNotifications";

/** Current verified Student outcome route; clears account-keyed memory on sign-out/switch and gates session recovery. */
export default function NotificationsScreen(): React.JSX.Element {
  const auth = useAuth();
  if (auth.status === "restoring" || auth.logoutPending || auth.logoutCleanupFailed) return <SessionGate />;
  if (auth.status !== "signedIn" || !auth.user || auth.user.role !== "STUDENT" || auth.user.status !== "ACTIVE") {
    return <Redirect href={{ pathname: "/login", params: { returnTo: "/notifications" } }} />;
  }
  return <PaymentNotifications key={auth.user.id} userId={auth.user.id} />;
}
