import type { OwnAbsenceRequestDetail, OwnAttendanceSession } from "@oak/shared";

/**
 * Describe a current own review without mistaking historical approval for an available credit.
 * @param row Own selected class snapshot. @param detail Latest authorized explanation/history read, when loaded.
 * @param historical True when explicitly viewing a closed episode. @returns Safe outcome copy/tone and new-version availability; no writes or inferred credit award.
 */
export function absenceOutcome(row: OwnAttendanceSession, detail: OwnAbsenceRequestDetail | null, historical = false) {
  const request = detail?.history[0] ?? detail?.request;
  const superseded = historical || !!request?.supersededAt || (detail !== null && (detail.mark !== "Absent" || detail.attendanceVersion !== row.attendanceVersion));
  const state = request?.state ?? row.request?.state;
  const canSubmit = !superseded && row.mark === "Absent" && (!state || state === "Rejected");
  if (superseded) return { title: "Previous attendance explanation", tone: "neutral" as const, canSubmit: false,
    message: detail?.medicalCreditState === "Redeemed" ? "Attendance has changed. The explanation stays in history and the session already granted to a renewed package is preserved. This class cannot earn another medical credit." : "Attendance has changed. This explanation and its decision are kept as history. An earlier approval cannot be reused for a new absence." };
  if (state === "Approved") return { title: "Medical absence approved", tone: "success" as const, canSubmit: false,
    message: detail?.medicalCreditState === "Available" ? "One medical credit is available for a future confirmed renewal. This class stays Absent and your current package is not refunded."
      : detail?.medicalCreditState === "Void" ? "The earlier medical credit is no longer available. Your approval is retained in history."
      : detail?.medicalCreditState === "Redeemed" ? "This class already contributed one session to a confirmed renewal. Your approval is recorded, and no additional credit is earned."
      : "Your explanation was approved. Refresh attendance to check the current future-renewal credit. The current package is not refunded." };
  if (state === "Rejected") return { title: "Explanation rejected", tone: "warning" as const, canSubmit,
    message: "Read the Admin feedback below. You can submit a new explanation for this current absence. No medical credit was earned by this rejection." };
  if (state === "Pending") return { title: "Explanation pending", tone: "warning" as const, canSubmit: false,
    message: "Waiting for Admin review. Attendance and your current package balance have not changed." };
  return { title: "Explain your absence", tone: "neutral" as const, canSubmit, message: "Supporting images are optional and private." };
}
