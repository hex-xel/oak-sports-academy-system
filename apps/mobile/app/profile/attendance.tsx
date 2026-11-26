import React from "react";
import { Redirect } from "expo-router";
import { useAuth } from "../../lib/auth-context";
import { SessionGate } from "../../features/auth/SessionGate";
import { StudentAttendance } from "../../features/attendance/AttendanceScreen";

/**
 * Gate the Profile Attendance destination before exposing even its navigation entry.
 * @returns Session recovery, exact Attendance login return, or account-keyed own records.
 * @remarks This route grants no API authority and persists no data.
 */
export default function AttendanceRoute(): React.JSX.Element {
  const auth = useAuth();
  if (auth.status === "restoring" || auth.logoutPending || auth.logoutCleanupFailed) return <SessionGate />;
  if (auth.status !== "signedIn" || !auth.user || auth.user.role !== "STUDENT" || auth.user.status !== "ACTIVE") {
    return <Redirect href={{ pathname: "/login", params: { returnTo: "/profile/attendance" } }} />;
  }
  return <StudentAttendance key={auth.user.id} userId={auth.user.id} />;
}
