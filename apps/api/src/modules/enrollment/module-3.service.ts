import type { Prisma } from "@prisma/client";
import { ApiError } from "../../middleware/error-handler.js";
import { confirmYellowBeltPromotionSchema, recordModule3EvaluationSchema } from "./module-3.schemas.js";

/**
 * Read the authorized Student's Module 3 projection in the current session transaction.
 * @param tx Restricted session transaction.
 * @param studentId Admin-selected Student or null for an own-account read.
 * @returns Eligibility, current attempt, and confirmed promotion.
 * @throws Safe authorization or database errors. No writes occur.
 */
export async function readModule3(tx: Prisma.TransactionClient, studentId: string | null): Promise<Prisma.JsonValue> {
  const [row] = await tx.$queryRaw<Array<{ value: Prisma.JsonValue }>>`
    SELECT public.oak_module_3_read(${studentId}::uuid) AS value`;
  if (!row) throw new ApiError("INTERNAL_ERROR");
  return row.value;
}

/**
 * Replay an original legacy binary evaluation, or record a separate explicit promotion.
 * @param tx Restricted Admin session transaction.
 * @param studentId Selected Student.
 * @param action Legacy evaluation replay or promotion. New results use the appointment checklist route.
 * @param body Untrusted request data.
 * @returns The immutable record ID, including on exact operation replay.
 * @throws Validation, authorization, or enrollment conflict on stale or ineligible intent.
 */
export async function writeModule3(tx: Prisma.TransactionClient, studentId: string,
  action: "evaluation" | "promotion", body: unknown): Promise<{ id: string }> {
  const intent = action === "evaluation" ? recordModule3EvaluationSchema.parse(body) : confirmYellowBeltPromotionSchema.parse(body);
  const result = "result" in intent ? intent.result : null;
  const evaluationId = "evaluationId" in intent ? intent.evaluationId : null;
  const [row] = await tx.$queryRaw<Array<{ id: string | null }>>`
    SELECT public.oak_module_3_legacy_decision(${studentId}::uuid, ${intent.operationId}::uuid,
      ${intent.expectedVersion}::integer, ${result}::text, ${evaluationId}::uuid, ${intent.confirmed}::boolean) AS id`;
  if (!row?.id) throw new ApiError("ENROLLMENT_CONFLICT");
  return { id: row.id };
}

/**
 * Read or submit the authenticated Student's evaluation application.
 * @param tx Verified session transaction.
 * @param submit Whether to create a pending request or return the existing status.
 * @returns Eligibility and the existing or newly created pending application.
 * @throws Enrollment conflict when submission is unavailable.
 */
export async function ownBeltEvaluationApplication(tx: Prisma.TransactionClient, submit: boolean): Promise<Prisma.JsonValue> {
  const [row] = await tx.$queryRaw<Array<{ value: Prisma.JsonValue }>>`
    SELECT public.oak_own_belt_evaluation_application(${submit}::boolean) AS value`;
  if (row?.value == null) throw new ApiError(submit ? "ENROLLMENT_CONFLICT" : "INTERNAL_ERROR");
  return row.value;
}

/**
 * List pending belt applications in submission order for the Administrator.
 * @param tx Verified Administrator transaction.
 * @param cursor Optional application ID from the previous page.
 * @param limit Validated page size.
 * @returns Pending application summaries and the next cursor.
 */
export async function listBeltEvaluationApplications(tx: Prisma.TransactionClient, cursor: string | undefined, limit: number) {
  const rows = await tx.$queryRaw<Array<{
    id: string; studentId: string; studentName: string; studentType: string; submittedAt: Date;
  }>>`SELECT * FROM public.oak_admin_belt_evaluation_applications(${cursor ?? null}::uuid, ${limit + 1}::integer)`;
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items.at(-1)?.id ?? null : null };
}

/**
 * Record that an Administrator reviewed an application, including on repeat requests.
 * @param tx Verified Administrator transaction.
 * @param id Validated application ID.
 * @returns The reviewed application ID.
 * @throws Enrollment conflict when the application does not exist.
 */
export async function reviewBeltEvaluationApplication(tx: Prisma.TransactionClient, id: string): Promise<{ id: string }> {
  const [row] = await tx.$queryRaw<Array<{ reviewed: boolean }>>`
    SELECT public.oak_review_belt_evaluation_application(${id}::uuid) AS reviewed`;
  if (!row?.reviewed) throw new ApiError("ENROLLMENT_CONFLICT");
  return { id };
}
