import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import type { AbsenceSubmissionReceipt } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";
import { appendAudit } from "../audit/audit.service.js";
import { absenceExplanationSchema } from "./attendance.schemas.js";

const receipt = z.object({ studentId: z.string().uuid(), operationId: z.string().uuid(), requestId: z.string().uuid(), attendanceId: z.string().uuid(),
  attendanceVersion: z.number().int().positive(), version: z.number().int().positive(), state: z.literal("Pending"), submittedAt: z.string().datetime({ precision: 3 }) }).strict();
const result = z.object({ outcome: z.enum(["OK", "CONFLICT", "INVALID"]), replayed: z.boolean().optional(), payload: receipt.optional() }).strict();
async function owner(tx: Prisma.TransactionClient): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ id: string; role: string }>>`SELECT id,role FROM public.users WHERE id=public.oak_current_user_id()`;
  if (rows[0]?.role !== "STUDENT") throw new ApiError("FORBIDDEN"); return rows[0].id;
}
function decode(value: unknown, userId: string): { payload: AbsenceSubmissionReceipt; replayed: boolean } {
  const parsed = result.safeParse(value); if (!parsed.success) throw new ApiError("INTERNAL_ERROR");
  if (parsed.data.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
  if (parsed.data.outcome !== "OK") throw new ApiError("ATTENDANCE_CONFLICT");
  if (!parsed.data.payload || typeof parsed.data.replayed !== "boolean" || parsed.data.payload.studentId !== userId) throw new ApiError("INTERNAL_ERROR");
  return { payload: parsed.data.payload, replayed: parsed.data.replayed };
}
/**
 * Submit an own current absence explanation and optional Ready image atomically with its original receipt/audit.
 * @param tx Verified restricted transaction. @param attendanceId Own recorded attendance. @param input Strict reviewed payload.
 * @returns Immutable original acknowledgment, including for an exact operation replay after correction.
 * @throws Safe validation/conflict/forbidden errors; rolls back completely on audit failure. No balance/credit/provider effects.
 */
export async function submitAbsenceExplanation(tx: Prisma.TransactionClient, attendanceId: string, input: unknown): Promise<AbsenceSubmissionReceipt> {
  const target = z.string().uuid().parse(attendanceId).toLowerCase(); const request = absenceExplanationSchema.parse(input); const userId = await owner(tx);
  const hash = createHash("sha256").update(JSON.stringify({ attendanceId: target, ...request })).digest("hex");
  const rows = await tx.$queryRaw<Array<{ result: unknown }>>`SELECT public.oak_absence_submit(${target}::uuid,${request.operationId}::uuid,
    ${request.expectedAttendanceVersion}::integer,${request.explanation}::text,${request.evidenceId ?? null}::uuid,${hash}::text) AS result`;
  const saved = decode(rows[0]?.result, userId);
  if (saved.payload.operationId !== request.operationId || saved.payload.attendanceId !== target) throw new ApiError("INTERNAL_ERROR");
  if (!saved.replayed) await appendAudit(tx, { userId, action: "ABSENCE_EXPLANATION_SUBMITTED", targetEntity: "AbsenceRequest", targetId: saved.payload.requestId, payload: {} });
  return saved.payload;
}
/** Recover only this Student's original SUBMIT receipt; unknown/foreign operations conflict uniformly without replaying a write. */
export async function getAbsenceSubmissionOperation(tx: Prisma.TransactionClient, operationId: string): Promise<AbsenceSubmissionReceipt> {
  const id = z.string().uuid().parse(operationId).toLowerCase(); const userId = await owner(tx);
  const rows = await tx.$queryRaw<Array<{ result: unknown }>>`SELECT public.oak_absence_submit_operation(${id}::uuid) AS result`;
  const saved = decode(rows[0]?.result, userId); if (saved.payload.operationId !== id) throw new ApiError("INTERNAL_ERROR"); return saved.payload;
}
