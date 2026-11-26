import type { AbsenceSubmissionReceipt, OwnAbsenceRequest, OwnAbsenceRequestDetail, SubmitAbsenceExplanationRequest } from "@oak/shared";
import { api, ApiClientError } from "./api";

const fail = (): never => { throw new ApiClientError("INVALID_RESPONSE"); };
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : fail();
const id = (v: unknown): string => typeof v === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v) ? v : fail();
const version = (v: unknown): number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 2_147_483_647 ? v : fail();
const instant = (v: unknown): string => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v ? v : fail();
const text = (v: unknown, limit: number): string => typeof v === "string" && v.trim().length > 0 && v.length <= limit ? v : fail();

/** Validate own original submission receipt; discard private extras and never infer current review state from it. */
export function parseAbsenceReceipt(value: unknown, userId: string, attendanceId: string, operationId: string): AbsenceSubmissionReceipt {
  const r = object(value); if (id(r.studentId) !== id(userId) || id(r.attendanceId) !== id(attendanceId) || id(r.operationId) !== id(operationId) || r.state !== "Pending") return fail();
  return { studentId: userId, attendanceId, operationId, requestId: id(r.requestId), attendanceVersion: version(r.attendanceVersion), version: version(r.version), state: "Pending", submittedAt: instant(r.submittedAt) };
}
function ownRequest(value: unknown): OwnAbsenceRequest {
  const r = object(value); const state = r.state; if (state !== "Pending" && state !== "Approved" && state !== "Rejected") return fail();
  const e = r.evidence === null ? null : object(r.evidence); const d = r.decision === null ? null : object(r.decision);
  if (e && (e.mimeType !== "image/png" && e.mimeType !== "image/jpeg" || typeof e.byteSize !== "number" || !Number.isInteger(e.byteSize) || e.byteSize < 5120 || e.byteSize > 5242880)) fail();
  if (state === "Pending" ? d !== null : d === null || d.decision !== (state === "Approved" ? "ApproveMedical" : "Reject")) fail();
  return { id: id(r.id), version: version(r.version), state, explanation: text(r.explanation, 500), createdAt: instant(r.createdAt), supersededAt: r.supersededAt === null ? null : instant(r.supersededAt),
    evidence: e ? { id: id(e.id), mimeType: e.mimeType as "image/png" | "image/jpeg", byteSize: e.byteSize as number } : null,
    decision: d ? { decision: d.decision as "ApproveMedical" | "Reject", reason: text(d.reason, 300), createdAt: instant(d.createdAt) } : null };
}
/**
 * Curate own explanation/history with scoped identities and descending versions.
 * @param value Untrusted API JSON. @param userId Verified route owner. @param attendanceId Selected own attendance. @param requestId Selected request UUID.
 * @returns Curated private detail, with current credit separate from historical decision.
 * @throws INVALID_RESPONSE on identity/shape/invariant mismatch. Pure; returns no keys or actor details.
 */
export function parseAbsenceDetail(value: unknown, userId: string, attendanceId: string, requestId: string): OwnAbsenceRequestDetail {
  const r = object(value);
  if (id(r.studentId) !== id(userId) || id(r.attendanceId) !== id(attendanceId) || !["Unmarked", "Present", "Absent"].includes(String(r.mark)) || !Array.isArray(r.history) || r.history.length > 20) return fail();
  const request = ownRequest(r.request); if (request.id !== id(requestId)) fail(); const history = r.history.map(ownRequest);
  if (new Set(history.map(row => row.id)).size !== history.length || history.some((row, i) => i > 0 && row.version >= history[i - 1]!.version)) fail();
  const nextCursor = r.nextCursor === null ? null : id(r.nextCursor); if (nextCursor !== null && nextCursor !== history.at(-1)?.id) fail();
  const credit = r.medicalCreditState;
  if (credit !== undefined && credit !== null && credit !== "Available" && credit !== "Void" && credit !== "Redeemed") return fail();
  if (credit === "Available" && r.mark !== "Absent") return fail();
  return { studentId: userId, attendanceId, retrievedAt: instant(r.retrievedAt), attendanceVersion: version(r.attendanceVersion), mark: r.mark as OwnAbsenceRequestDetail["mark"], request, history, nextCursor,
    ...(credit === undefined ? {} : { medicalCreditState: credit }) };
}
/** Fixed own explanation gateway; explicit retries retain the original request/operation, and background reads do not renew activity. */
export const absenceApi = {
  submit: async (userId: string, attendanceId: string, request: SubmitAbsenceExplanationRequest) => {
    const receipt = parseAbsenceReceipt(await api.request(`/student/attendance/${id(attendanceId)}/explanations`, "POST", request), userId, attendanceId, request.operationId);
    if (receipt.attendanceVersion !== request.expectedAttendanceVersion) return fail(); return receipt;
  },
  operation: async (userId: string, attendanceId: string, operationId: string) => parseAbsenceReceipt(
    await api.request(`/student/attendance/operations/${id(operationId)}`, "GET"), userId, attendanceId, operationId),
  detail: async (userId: string, attendanceId: string, requestId: string, cursor: string | null = null, interactive = false) => parseAbsenceDetail(
    await api.request(`/student/attendance/requests/${id(requestId)}?limit=20${cursor ? `&cursor=${id(cursor)}` : ""}${interactive ? "&activity=interactive" : ""}`, "GET"), userId, attendanceId, requestId),
};
/** Validate the safe original upload intent state without retaining internal metadata. */
export function parseAbsenceEvidence(value: unknown): { evidenceId: string; state: "Ready" | "Pending" | "CleanupPending" | "Unavailable" } {
  const r = object(value); if (r.state !== "Ready" && r.state !== "Pending" && r.state !== "CleanupPending" && r.state !== "Unavailable") return fail();
  return { evidenceId: id(r.evidenceId), state: r.state };
}
