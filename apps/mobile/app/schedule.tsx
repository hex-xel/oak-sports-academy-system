import React from "react";
import { Redirect, useLocalSearchParams } from "expo-router";
import { useAuth } from "../lib/auth-context";
import { SessionGate } from "../features/auth/SessionGate";
import { StudentSchedule } from "../features/schedule/ScheduleScreen";
import { scheduleSelection } from "../lib/schedule-selection";

/** Verified Student Schedule route; restoration/expiry remain guarded and account changes discard private view memory. */
export default function ScheduleScreen() {
  const auth = useAuth(); const params = useLocalSearchParams();
  if (auth.status === "restoring" || auth.logoutPending || auth.logoutCleanupFailed) return <SessionGate />;
  if (auth.status !== "signedIn" || !auth.user || auth.user.role !== "STUDENT" || auth.user.status !== "ACTIVE") return <Redirect href={{ pathname: "/login", params: { returnTo: "/schedule" } }} />;
  return <StudentSchedule key={auth.user.id} userId={auth.user.id} initialDate={scheduleSelection(params.date)} />;
}
