import { adminFetch } from "../../../lib/admin-fetch";
import type { AdminAbsenceSummary, AdminAbsencePage, AdminAbsenceDetail, AbsenceDecisionReceipt, OwnAbsenceRequest, DecideAbsenceRequest, AbsenceRequestState } from "@shared/attendance";
import { AttendanceFailure, createAttendanceClient } from "./attendance-client";
const bad = (): never => { throw new AttendanceFailure(502, "Absence review data could not be verified. Reload current records."); };
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : bad();
const id = (v: unknown): string => typeof v === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v) ? v : bad();
const num = (v: unknown, min = 0, max = 2_147_483_647): number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : bad();
const instant = (v: unknown): string => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v ? v : bad();
const text = (v: unknown, max: number): string => typeof v === "string" && v.trim().length > 0 && v.length <= max ? v : bad();
const state = (v: unknown): AbsenceRequestState => v === "Pending" || v === "Approved" || v === "Rejected" ? v : bad();
function summary(v: unknown): AdminAbsenceSummary {
  const r = object(v); const startsAt = instant(r.startsAt), endsAt = instant(r.endsAt); if (endsAt <= startsAt || typeof r.superseded !== "boolean") return bad();
  return { id: id(r.id), studentId: id(r.studentId), studentName: text(r.studentName, 201), attendanceId: id(r.attendanceId), attendanceVersion: num(r.attendanceVersion, 1), requestVersion: num(r.requestVersion, 1),
    state: state(r.state), superseded: r.superseded, startsAt, endsAt, coachName: text(r.coachName, 120), submittedAt: instant(r.submittedAt) };
}
function reason(v: unknown): OwnAbsenceRequest {
  const r = object(v), status = state(r.state); const e = r.evidence === null ? null : object(r.evidence), d = r.decision === null ? null : object(r.decision);
  if (e && e.mimeType !== "image/png" && e.mimeType !== "image/jpeg") return bad();
  if (status === "Pending" ? d !== null : d === null || d.decision !== (status === "Approved" ? "ApproveMedical" : "Reject")) return bad();
  return { id: id(r.id), version: num(r.version, 1), state: status, explanation: text(r.explanation, 500), createdAt: instant(r.createdAt), supersededAt: r.supersededAt === null ? null : instant(r.supersededAt),
    evidence: e ? { id: id(e.id), mimeType: e.mimeType as "image/png" | "image/jpeg", byteSize: num(e.byteSize, 5120, 5242880) } : null,
    decision: d ? { decision: d.decision as "ApproveMedical" | "Reject", reason: text(d.reason, 300), createdAt: instant(d.createdAt) } : null };
}
/** Curate bounded matching-filter queue rows and strict descending stable keys; no medical text in list state. */
export function parseAbsenceReviewPage(v: unknown, expected: AbsenceRequestState): AdminAbsencePage {
  const r = object(v); if (r.state !== expected || !Array.isArray(r.items) || r.items.length > 20) return bad(); const items = r.items.map(summary);
  const key = (row: AdminAbsenceSummary) => `${row.submittedAt}/${row.id}`;
  if (new Set(items.map(row => row.id)).size !== items.length || items.some((row, i) => row.state !== expected || row.superseded || (i > 0 && key(items[i - 1]!) <= key(row)))) bad();
  const cursor = r.nextCursor; if (cursor !== null && (typeof cursor !== "string" || !/^[A-Za-z0-9_-]{1,1024}$/.test(cursor) || !items.length)) return bad();
  return { state: expected, retrievedAt: instant(r.retrievedAt), items, nextCursor: cursor };
}
/** Curate selected own-authorized Admin text/history/balance; reject forged target, unsupported evidence or inconsistent decision flags. */
export function parseAbsenceReviewDetail(v: unknown, expected: string): AdminAbsenceDetail {
  const r = object(v), s = summary(r.summary), request = reason(r.request), b = object(r.balance);
  if (s.id !== id(expected) || request.id !== s.id || request.state !== s.state || request.version !== s.requestVersion || !Array.isArray(r.history) || r.history.length > 20 || typeof r.canDecide !== "boolean") return bad();
  const history = r.history.map(reason); const nextCursor = r.nextCursor === null ? null : id(r.nextCursor);
  if (new Set(history.map(row => row.id)).size !== history.length || history.some((row, i) => i > 0 && row.version >= history[i - 1]!.version) || (nextCursor !== null && nextCursor !== history.at(-1)?.id)) bad();
  const balance = { totalSessions: num(b.totalSessions, 10), usedSessions: num(b.usedSessions), remainingSessions: num(b.remainingSessions), unconsumedReservations: num(b.unconsumedReservations) };
  const credit = r.medicalCreditState; if (credit !== null && credit !== "Available" && credit !== "Void" && credit !== "Redeemed") return bad();
  if (balance.usedSessions + balance.remainingSessions !== balance.totalSessions || balance.usedSessions + balance.unconsumedReservations > balance.totalSessions || (r.canDecide && (s.state !== "Pending" || s.superseded))) bad();
  return { retrievedAt: instant(r.retrievedAt), summary: s, request, history, nextCursor, balance, canDecide: r.canDecide, medicalCreditState: credit };
}
/** Verify the immutable original receipt against the reviewed target/intent, including future-only credit consistency. */
export function parseAbsenceDecisionReceipt(v: unknown, requestId: string, input: DecideAbsenceRequest): AbsenceDecisionReceipt {
  const r = object(v); const approved = input.decision === "ApproveMedical";
  if (id(r.requestId) !== id(requestId) || id(r.operationId) !== id(input.operationId) || r.decision !== input.decision || r.state !== (approved ? "Approved" : "Rejected") ||
    num(r.requestVersion, 1) !== input.expectedRequestVersion || num(r.attendanceVersion, 1) !== input.expectedAttendanceVersion) return bad();
  const disposition: "Available" | "AlreadyRedeemed" | null = approved ? r.medicalCreditState === "Available" ? "Available" : r.medicalCreditState === "AlreadyRedeemed" ? "AlreadyRedeemed" : bad() : null;
  if (approved ? disposition === "AlreadyRedeemed" && r.creditRevisionId !== null : r.medicalCreditState !== null || r.creditId !== null || r.creditRevisionId !== null || r.creditVersion !== null) return bad();
  return { operationId: input.operationId, requestId, decisionId: id(r.decisionId), attendanceId: id(r.attendanceId), attendanceVersion: input.expectedAttendanceVersion, requestVersion: input.expectedRequestVersion,
    decision: input.decision, state: approved ? "Approved" : "Rejected", creditId: approved ? id(r.creditId) : null, creditRevisionId: disposition === "Available" ? id(r.creditRevisionId) : null,
    creditVersion: approved ? num(r.creditVersion, 1) : null, medicalCreditState: disposition, decidedAt: instant(r.decidedAt) };
}
/** Fixed BFF adapter surface; binary evidence never exposes credentials, provider URLs or storage keys. */
export type AbsenceReviewClient = {
  identity: () => Promise<string>;
  list: (state: AbsenceRequestState, cursor: string | null, interactive: boolean) => Promise<AdminAbsencePage>;
  detail: (requestId: string, cursor: string | null, interactive: boolean) => Promise<AdminAbsenceDetail>;
  decide: (requestId: string, input: DecideAbsenceRequest) => Promise<AbsenceDecisionReceipt>;
  operation: (requestId: string, input: DecideAbsenceRequest) => Promise<AbsenceDecisionReceipt>;
  image: (evidenceId: string) => Promise<Blob>;
};
/** Build same-origin no-store bounded browser reads/writes, without polling or automatic mutation retry. */
export function createAbsenceReviewClient(): AbsenceReviewClient {
  async function request(path: string, body?: DecideAbsenceRequest, binary = false): Promise<unknown> {
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const res = await adminFetch(path, { method: body ? "POST" : "GET", credentials: "same-origin", cache: "no-store", signal: controller.signal,
        headers: { Accept: binary ? "image/png,image/jpeg" : "application/json", ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (!res.ok) {
        await res.body?.cancel(); const wait = res.headers.get("Retry-After"); const seconds = wait && /^\d{1,6}$/.test(wait) ? Math.max(1, Number(wait)) : 60;
        throw new AttendanceFailure(res.status, res.status === 429 ? "Too many requests. Wait before retrying." : res.status === 409 ? "The explanation or attendance changed. Reload before another decision."
          : res.status === 401 || res.status === 403 ? "Your Admin session changed. Reload to continue." : res.status === 400 ? "Check the decision and required note." : "Could not confirm the result. Retry the original action.", res.status === 429 ? seconds : 0);
      }
      if (!res.body) return bad(); const reader = res.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
      try { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength;
        if (size > (binary ? 5242880 : 131072)) { await reader.cancel(); return bad(); } chunks.push(part.value); } } finally { reader.releaseLock(); }
      if (binary) { const mime = res.headers.get("Content-Type")?.split(";")[0]; if (size < 5120 || (mime !== "image/png" && mime !== "image/jpeg")) return bad(); return new Blob(chunks.map(chunk => Uint8Array.from(chunk)), { type: mime }); }
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await new Blob(chunks.map(chunk => Uint8Array.from(chunk))).arrayBuffer())) as unknown;
    } catch (e) { if (e instanceof AttendanceFailure) throw e; throw new AttendanceFailure(0, "Could not connect or the request timed out. Your decision note is kept."); }
    finally { clearTimeout(timer); }
  }
  return {
    identity: createAttendanceClient().identity,
    list: async (state, cursor, interactive) => parseAbsenceReviewPage(await request(`/api/admin/attendance/reasons?${new URLSearchParams({ state, limit: "20", activity: interactive ? "interactive" : "background", ...(cursor ? { cursor } : {}) })}`), state),
    detail: async (requestId, cursor, interactive) => parseAbsenceReviewDetail(await request(`/api/admin/attendance/reasons/${id(requestId)}?limit=20${cursor ? `&cursor=${id(cursor)}` : ""}&activity=${interactive ? "interactive" : "background"}`), requestId),
    decide: async (requestId, input) => parseAbsenceDecisionReceipt(await request(`/api/admin/attendance/reasons/${id(requestId)}/decision`, input), requestId, input),
    operation: async (requestId, input) => parseAbsenceDecisionReceipt(await request(`/api/admin/attendance/reason-operations/${id(input.operationId)}`), requestId, input),
    image: async evidenceId => await request(`/api/admin/attendance/evidence/${id(evidenceId)}/content`, undefined, true) as Blob,
  };
}
