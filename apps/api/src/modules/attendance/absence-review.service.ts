import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import type { AdminAbsencePage, AdminAbsenceDetail, AbsenceDecisionReceipt } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";
import { appendAudit } from "../audit/audit.service.js";
import { absenceQueueQuerySchema, absenceDecisionSchema, ownAbsenceRequestQuerySchema } from "./attendance.schemas.js";
import { ownAbsenceRequestResponseSchema } from "./student-attendance.service.js";
const uuid = z.string().uuid().transform(value => value.toLowerCase()); const version = z.number().int().min(1).max(2_147_483_647);
const instant = z.string().datetime({ precision: 3 });
const summary = z.object({ id: uuid, studentId: uuid, studentName: z.string().min(1).max(201), attendanceId: uuid, attendanceVersion: version, requestVersion: version,
  state: z.enum(["Pending", "Approved", "Rejected"]), superseded: z.boolean(), startsAt: instant, endsAt: instant, coachName: z.string().min(1).max(120), submittedAt: instant }).strict().refine(row => row.endsAt > row.startsAt);
const balance = z.object({ totalSessions: z.number().int().min(10).max(2_147_483_647), usedSessions: z.number().int().min(0).max(2_147_483_647), remainingSessions: z.number().int().min(0).max(2_147_483_647), unconsumedReservations: z.number().int().min(0).max(2_147_483_647) }).strict()
  .refine(row => row.usedSessions + row.remainingSessions === row.totalSessions && row.usedSessions + row.unconsumedReservations <= row.totalSessions);
const detail = z.object({ retrievedAt: instant, summary, request: ownAbsenceRequestResponseSchema, history: z.array(ownAbsenceRequestResponseSchema).max(50), nextCursor: uuid.nullable(),
  canDecide: z.boolean(), balance, medicalCreditState: z.enum(["Available", "Void", "Redeemed"]).nullable() }).strict();
const receipt = z.object({ operationId: uuid, requestId: uuid, decisionId: uuid, attendanceId: uuid, attendanceVersion: version, requestVersion: version,
  decision: z.enum(["ApproveMedical", "Reject"]), state: z.enum(["Approved", "Rejected"]), creditId: uuid.nullable(), creditRevisionId: uuid.nullable(), creditVersion: version.nullable(),
  medicalCreditState: z.enum(["Available", "AlreadyRedeemed"]).nullable(), decidedAt: instant }).strict().refine(row => row.decision === "ApproveMedical"
    ? row.state === "Approved" && row.creditId !== null && row.creditVersion !== null &&
      (row.medicalCreditState === "Available" ? row.creditRevisionId !== null : row.medicalCreditState === "AlreadyRedeemed" && row.creditRevisionId === null)
    : row.state === "Rejected" && row.creditId === null && row.creditRevisionId === null && row.creditVersion === null && row.medicalCreditState === null);
const anchor = z.object({ actorId: uuid, state: z.enum(["Pending", "Approved", "Rejected"]), id: uuid, createdAt: instant }).strict();
async function admin(tx: Prisma.TransactionClient): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ id: string; role: string }>>`SELECT id,role FROM public.users WHERE id=public.oak_current_user_id()`;
  if (rows[0]?.role !== "ADMIN") throw new ApiError("FORBIDDEN"); return rows[0].id;
}
function output(rows: Array<{ result: unknown }>) {
  const r = z.object({ outcome: z.enum(["OK", "CONFLICT", "INVALID"]), payload: z.unknown().optional(), replayed: z.boolean().optional() }).strict().safeParse(rows[0]?.result);
  if (rows.length !== 1 || !r.success) throw new ApiError("INTERNAL_ERROR");
  if (r.data.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR"); if (r.data.outcome !== "OK") throw new ApiError("ATTENDANCE_CONFLICT"); return r.data;
}
/**
 * Read the bounded latest Admin queue without medical text or unsubmitted images.
 * @param tx Verified restricted transaction. @param input State/paging/activity query; cursor binds actor/filter/anchor.
 * @returns Curated queue and scoped next cursor. @throws Safe authorization/validation/conflict/internal errors; performs reads only.
 */
export async function listAbsenceReviews(tx: Prisma.TransactionClient, input: unknown): Promise<AdminAbsencePage> {
  const actorId = await admin(tx); const query = absenceQueueQuerySchema.parse(input); const state = query.state ?? "Pending";
  let cursor: z.infer<typeof anchor> | null = null;
  if (query.cursor) { try { const bytes = Buffer.from(query.cursor, "base64url"); if (bytes.toString("base64url") !== query.cursor) throw 0; cursor = anchor.parse(JSON.parse(bytes.toString("utf8"))); }
    catch { throw new ApiError("VALIDATION_ERROR"); }
    if (cursor.actorId !== actorId || cursor.state !== state) throw new ApiError("ATTENDANCE_CONFLICT"); }
  const rows = await tx.$queryRaw<Array<{ result: unknown }>>`SELECT public.oak_absence_admin_queue(${state}::text,${cursor?.id ?? null}::uuid,${cursor?.createdAt ?? null}::timestamptz,${query.limit}::integer) AS result`;
  const parsed = z.object({ state: z.literal(state), retrievedAt: instant, items: z.array(summary).max(50), cursor: z.object({ id: uuid, createdAt: instant }).strict().nullable() }).strict().safeParse(output(rows).payload);
  if (!parsed.success) throw new ApiError("INTERNAL_ERROR"); const value = parsed.data;
  const key = (row: { submittedAt: string; id: string }) => `${row.submittedAt}/${row.id}`;
  if (value.items.length > query.limit || value.items.some((row, i) => row.state !== state || row.superseded || (i > 0 && key(value.items[i - 1]!) <= key(row))) || new Set(value.items.map(row => row.id)).size !== value.items.length ||
    (value.cursor && (value.cursor.id !== value.items.at(-1)?.id || value.cursor.createdAt !== value.items.at(-1)?.submittedAt))) throw new ApiError("INTERNAL_ERROR");
  return { state, retrievedAt: value.retrievedAt, items: value.items, nextCursor: value.cursor ? Buffer.from(JSON.stringify({ actorId, state, ...value.cursor })).toString("base64url") : null };
}
/**
 * Read selected private text/history and current balance/credit without storage keys or unrelated profiles.
 * @param tx Verified restricted transaction. @param requestId Submitted request UUID. @param input Bounded history query.
 * @returns Curated selected detail. @throws Safe authorization/validation/conflict/internal errors; performs reads only.
 */
export async function getAbsenceReview(tx: Prisma.TransactionClient, requestId: string, input: unknown): Promise<AdminAbsenceDetail> {
  await admin(tx); const id = uuid.parse(requestId); const query = ownAbsenceRequestQuerySchema.parse(input);
  const rows = await tx.$queryRaw<Array<{ result: unknown }>>`SELECT public.oak_absence_admin_detail(${id}::uuid,${query.cursor ?? null}::uuid,${query.limit}::integer) AS result`;
  const parsed = detail.safeParse(output(rows).payload);
  if (!parsed.success || parsed.data.summary.id !== id || parsed.data.request.id !== id || parsed.data.summary.requestVersion !== parsed.data.request.version || parsed.data.summary.state !== parsed.data.request.state ||
    parsed.data.history.length > query.limit || parsed.data.history.some((row, i, all) => i > 0 && all[i - 1]!.version <= row.version) ||
    (parsed.data.nextCursor !== null && parsed.data.nextCursor !== parsed.data.history.at(-1)?.id) ||
    (parsed.data.canDecide && (parsed.data.summary.superseded || parsed.data.request.state !== "Pending"))) throw new ApiError("INTERNAL_ERROR");
  return parsed.data;
}
/**
 * Commit explicit review and receipt/audit atomically; earn a future credit only if the original class has never been redeemed.
 * @param tx Verified restricted transaction. @param requestId Reviewed request UUID. @param input Confirmed version-bound decision and note.
 * @returns Original immutable receipt, including on exact replay. AlreadyRedeemed records approval without another EARN/revision.
 * @throws Safe validation/authorization/conflict/internal errors; caller rolls back on failure. Never refunds the source or removes a redeemed benefit.
 */
export async function decideAbsenceReview(tx: Prisma.TransactionClient, requestId: string, input: unknown): Promise<AbsenceDecisionReceipt> {
  const actor = await admin(tx); const id = uuid.parse(requestId); const request = absenceDecisionSchema.parse(input);
  const hash = createHash("sha256").update(JSON.stringify({ requestId: id, ...request })).digest("hex");
  const rows = await tx.$queryRaw<Array<{ result: unknown }>>`SELECT public.oak_absence_decide(${id}::uuid,${request.operationId}::uuid,${request.expectedRequestVersion}::integer,
    ${request.expectedAttendanceVersion}::integer,${request.decision}::text,${request.reason}::text,${hash}::text) AS result`;
  const decoded = output(rows); const parsed = receipt.safeParse(decoded.payload);
  if (!parsed.success || parsed.data.requestId !== id || parsed.data.operationId !== request.operationId || parsed.data.decision !== request.decision ||
    parsed.data.requestVersion !== request.expectedRequestVersion || parsed.data.attendanceVersion !== request.expectedAttendanceVersion || typeof decoded.replayed !== "boolean") throw new ApiError("INTERNAL_ERROR");
  if (!decoded.replayed) await appendAudit(tx, { userId: actor, action: "ABSENCE_REVIEW_DECIDED", targetEntity: "AbsenceRequest", targetId: id, payload: {} });
  return parsed.data;
}
/**
 * Recover only this Admin actor's original decision receipt.
 * @param tx Verified restricted transaction. @param operationId Original decision UUID.
 * @returns Immutable original receipt. @throws Safe errors; unknown/foreign/wrong-kind operations conflict uniformly. Reads only.
 */
export async function getAbsenceDecisionOperation(tx: Prisma.TransactionClient, operationId: string): Promise<AbsenceDecisionReceipt> {
  await admin(tx); const id = uuid.parse(operationId);
  const rows = await tx.$queryRaw<Array<{ result: unknown }>>`SELECT public.oak_absence_decision_operation(${id}::uuid) AS result`;
  const parsed = receipt.safeParse(output(rows).payload); if (!parsed.success || parsed.data.operationId !== id) throw new ApiError("INTERNAL_ERROR"); return parsed.data;
}
