import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { ModuleProgressReceipt, AdminModuleProgressPage, ModuleStudentPage, StudentModuleProgressPage } from "@oak/shared";
import { ApiError, SessionContextError } from "../../middleware/error-handler.js";
import { moduleCompletionSchema, moduleReversalSchema, renewalHistoryQuerySchema, renewalModuleParamSchema } from "./renewal.schemas.js";

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const version = z.number().int().min(1).max(2_147_483_647);
const instant = z.string().datetime({ precision: 3 }).refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const moduleNumber = z.union([z.literal(1), z.literal(2)]);
const progress = z.object({ module: moduleNumber, version, state: z.enum(["InProgress", "Completed"]), completedAt: instant.nullable() }).strict()
  .refine(row => (row.state === "Completed") === (row.completedAt !== null));
const receipt = z.object({ operationId: uuid, studentId: uuid, progressId: uuid, revisionId: uuid, progress, recordedAt: instant }).strict()
  .refine(row => row.progress.version > 1 && (row.progress.state !== "Completed" || row.progress.completedAt === row.recordedAt));
const moduleRow = z.object({ module: moduleNumber, version, state: z.enum(["InProgress", "Completed"]), completedAt: instant.nullable(),
  hasPaidTraining: z.boolean(), canComplete: z.boolean(), canReverse: z.boolean() }).strict().refine(row =>
  (row.state === "Completed") === (row.completedAt !== null) && (!row.canComplete || row.hasPaidTraining && row.state === "InProgress") && (!row.canReverse || row.state === "Completed"));
const historyRow = z.object({ id: uuid, operationId: uuid, module: moduleNumber, version: version.min(2), action: z.enum(["COMPLETE", "REVERSE"]), note: z.string().trim().min(1).max(300), recordedAt: instant }).strict();
const page = z.object({ studentId: uuid, enrollmentId: uuid, retrievedAt: instant, modules: z.array(moduleRow).length(2), history: z.array(historyRow).max(50), cursor: uuid.nullable() }).strict()
  .refine(row => row.modules[0]?.module === 1 && row.modules[1]?.module === 2 && !(row.modules[1]?.state === "Completed" && row.modules[0]?.state !== "Completed"));
const anchor = z.object({ actorId: uuid, studentId: uuid, revisionId: uuid }).strict();

async function admin(tx: Prisma.TransactionClient): Promise<string> {
  const users = await tx.$queryRaw<Array<{ id: string; role: string }>>`SELECT id,role FROM public.users WHERE id=public.oak_current_user_id()`;
  if (!users[0]) throw new SessionContextError(); if (users[0].role !== "ADMIN") throw new ApiError("FORBIDDEN"); return users[0].id;
}
function failure(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010") {
    const code = error.meta?.["code"];
    if (code === "28000") throw new SessionContextError(); if (code === "42501") throw new ApiError("FORBIDDEN");
    if (["40001", "40P01", "55P03", "23505", "23514"].includes(String(code))) throw new ApiError("ENROLLMENT_CONFLICT");
  }
  throw error;
}
function result(rows: Array<{ result: unknown }>): { outcome: "OK" | "INVALID" | "CONFLICT"; payload?: unknown; receipt?: unknown; replayed?: boolean | undefined } {
  const value = z.object({ outcome: z.enum(["OK", "INVALID", "CONFLICT"]), payload: z.unknown().optional(), receipt: z.unknown().optional(), replayed: z.boolean().optional() }).strict().safeParse(rows[0]?.result);
  if (rows.length !== 1 || !value.success) throw new ApiError("INTERNAL_ERROR");
  if (value.data.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
  if (value.data.outcome !== "OK") throw new ApiError("ENROLLMENT_CONFLICT"); return value.data;
}

/**
 * Record one explicit assessed completion/reversal in the verified transaction.
 * @param tx Restricted Admin transaction. @param studentId Target Student UUID. @param module Target1/2 string.
 * @param input Confirmed actor operation/version and private assessment/reason. @param action Fixed route-selected action.
 * @returns Original immutable receipt on exact replay; atomic private history and generic audit on first commit.
 * @throws Safe validation/authorization/conflict/internal errors; no package/booking/type/belt changes or provider calls.
 */
export async function changeModuleProgress(tx: Prisma.TransactionClient, studentId: string, module: string, input: unknown, action: "COMPLETE" | "REVERSE"): Promise<ModuleProgressReceipt> {
  await admin(tx); const id = uuid.parse(studentId); const target = renewalModuleParamSchema.parse(module);
  const value = action === "COMPLETE" ? moduleCompletionSchema.parse(input) : moduleReversalSchema.parse(input);
  const note = "assessmentNote" in value ? value.assessmentNote : value.reason;
  try {
    const rows = await tx.$queryRaw<Array<{ result: unknown }>>`SELECT public.oak_module_change(${id}::uuid,${target}::integer,${action}::text,${value.operationId}::uuid,${value.expectedVersion}::integer,${note}::text,${value.confirmed}::boolean) AS result`;
    const data = result(rows); const parsed = receipt.safeParse(data.receipt);
    if (!parsed.success || typeof data.replayed !== "boolean" || parsed.data.studentId !== id || parsed.data.operationId !== value.operationId ||
      parsed.data.progress.module !== target || parsed.data.progress.version !== value.expectedVersion + 1 || parsed.data.progress.state !== (action === "COMPLETE" ? "Completed" : "InProgress")) throw new ApiError("INTERNAL_ERROR");
    return parsed.data;
  } catch (error) { return failure(error); }
}

/**
 * Replay a historical assessed completion without allowing a new public completion to bypass its checklist.
 * @param tx Verified Admin transaction. @param studentId Route target. @param module Module 1/2 route value.
 * @param input Original confirmed legacy intent; SQL still verifies exact target/version/note hash.
 * @returns The original receipt without reapplying a completion or undoing a later correction.
 * @throws Safe conflict for an unrecorded operation, or existing auth/validation errors. New completions use the checklist writer.
 */
export async function replayLegacyModuleCompletion(tx:Prisma.TransactionClient,studentId:string,module:string,input:unknown):Promise<ModuleProgressReceipt>{
  await admin(tx);uuid.parse(studentId);renewalModuleParamSchema.parse(module);
  const value=moduleCompletionSchema.parse(input);
  if(!await recoverModuleOperation(tx,value.operationId)) throw new ApiError("ENROLLMENT_CONFLICT");
  return changeModuleProgress(tx,studentId,module,value,"COMPLETE");
}

/**
 * Read scoped current flags and bounded descending private assessment history.
 * @param tx Verified restricted Admin transaction. @param studentId Paid Newly White Belt target. @param input Limit/activity and actor/Student-bound cursor.
 * @returns Virtual uncompleted version1 rows when no assessment exists; reads never create progress.
 * @throws Safe scope/validation/conflict/integrity errors. Does not expose notes to Students or generic feeds.
 */
export async function readModuleProgress(tx: Prisma.TransactionClient, studentId: string, input: unknown): Promise<AdminModuleProgressPage> {
  const actorId = await admin(tx); const id = uuid.parse(studentId); const query = renewalHistoryQuerySchema.parse(input); let cursor: string | null = null;
  if (query.cursor) {
    try { const bytes = Buffer.from(query.cursor, "base64url"); if (bytes.toString("base64url") !== query.cursor) throw new Error();
      const value = anchor.parse(JSON.parse(bytes.toString("utf8"))); if (value.actorId !== actorId || value.studentId !== id) throw new Error(); cursor = value.revisionId;
    } catch { throw new ApiError("VALIDATION_ERROR"); }
  }
  try {
    const rows = await tx.$queryRaw<Array<{ result: unknown }>>`SELECT public.oak_module_read(${id}::uuid,${cursor}::uuid,${query.limit}::integer) AS result`;
    const parsed = page.safeParse(result(rows).payload); if (!parsed.success || parsed.data.studentId !== id || parsed.data.history.length > query.limit) throw new ApiError("INTERNAL_ERROR");
    const value = parsed.data; const key = (row: { recordedAt: string; id: string }) => `${row.recordedAt}/${row.id}`;
    if (new Set(value.history.map(row => row.id)).size !== value.history.length || value.history.some((row, i) => row.recordedAt > value.retrievedAt || i > 0 && key(value.history[i - 1]!) <= key(row)) ||
      value.cursor !== null && value.cursor !== value.history.at(-1)?.id) throw new ApiError("INTERNAL_ERROR");
    const { cursor: next, ...output } = value;
    return { ...output, nextCursor: next ? Buffer.from(JSON.stringify({ actorId, studentId: id, revisionId: next })).toString("base64url") : null };
  } catch (error) { return failure(error); }
}

/**
 * Recover only the current Admin's original module operation; never replay a mutation.
 * @param tx Verified restricted Admin transaction. @param operationId Original operation UUID.
 * @returns Original receipt or null uniformly for missing/other-actor operations.
 * @throws Safe auth/validation/integrity/database errors. Reads only and excludes private assessment notes.
 */
export async function recoverModuleOperation(tx: Prisma.TransactionClient, operationId: string): Promise<ModuleProgressReceipt | null> {
  await admin(tx); const id = uuid.parse(operationId);
  try {
    const rows = await tx.$queryRaw<Array<{ value: unknown }>>`SELECT public.oak_module_operation(${id}::uuid) AS value`;
    if (rows.length !== 1) throw new ApiError("INTERNAL_ERROR"); if (rows[0]?.value === null) return null;
    const parsed = receipt.safeParse(rows[0]?.value); if (!parsed.success || parsed.data.operationId !== id) throw new ApiError("INTERNAL_ERROR"); return parsed.data;
  } catch (error) { return failure(error); }
}


/** Bounded paid Student picker; scoped cursor binds actor/search. Reads only; throws safe validation/auth errors. */
export async function listModuleStudents(tx: Prisma.TransactionClient, input: unknown): Promise<ModuleStudentPage> {
  const actorId = await admin(tx);
  const q = renewalHistoryQuerySchema.extend({ search: z.string().trim().min(1).max(80).optional() }).parse(input);
  const filter = q.search ?? ""; let cursor: string | null = null;
  if (q.cursor) { try {
    const bytes = Buffer.from(q.cursor,"base64url");
    const decoded = z.object({ actorId: uuid, filter: z.string().max(80), id: uuid }).strict().parse(JSON.parse(bytes.toString("utf8")));
    if (bytes.toString("base64url") !== q.cursor || decoded.actorId !== actorId || decoded.filter !== filter) throw new Error(); cursor = decoded.id;
  } catch { throw new ApiError("VALIDATION_ERROR"); } }
  try {
    const rows = await tx.$queryRaw<Array<{ value: unknown }>>`SELECT public.oak_module_students(${cursor}::uuid,${q.limit}::integer,${q.search ?? null}::text) AS value`;
    const parsed = z.object({ items: z.array(z.object({ studentId: uuid, studentName: z.string().min(1).max(300) }).strict()).max(50), cursor: uuid.nullable() }).strict().safeParse(rows[0]?.value);
    if (rows.length !== 1 || !parsed.success || parsed.data.items.length > q.limit) throw new ApiError("INTERNAL_ERROR");
    const { items, cursor: next } = parsed.data;
    if (items.some((r,i) => (i>0 && items[i-1]!.studentId >= r.studentId) || (cursor !== null && r.studentId <= cursor)) || next && next !== items.at(-1)?.studentId) throw new ApiError("INTERNAL_ERROR");
    return { items, nextCursor: next ? Buffer.from(JSON.stringify({ actorId, filter, id: next })).toString("base64url") : null };
  } catch(error) { return failure(error); }
}

/** Own note-free module/history read; actor derived from verified session, never a requested Student. No writes. */
export async function readOwnModuleProgress(tx: Prisma.TransactionClient, input: unknown): Promise<StudentModuleProgressPage> {
  const q = renewalHistoryQuerySchema.parse(input);
  const users = await tx.$queryRaw<Array<{ id: string; role: string }>>`SELECT id,role FROM public.users WHERE id=public.oak_current_user_id()`;
  if (!users[0]) throw new SessionContextError(); if (users[0].role !== "STUDENT") throw new ApiError("FORBIDDEN");
  const cursor = q.cursor ? uuid.parse(q.cursor) : null;
  try {
    const rows = await tx.$queryRaw<Array<{ value: unknown }>>`SELECT public.oak_module_self(${cursor}::uuid,${q.limit}::integer) AS value`;
    const parsed = z.object({ studentId: uuid, retrievedAt: instant, modules: z.array(progress).max(2),
      history: z.array(historyRow.omit({ operationId: true, note: true })).max(50), nextCursor: uuid.nullable() }).strict().safeParse(rows[0]?.value);
    if (rows.length !== 1 || !parsed.success || parsed.data.studentId !== users[0].id || parsed.data.history.length > q.limit ||
      parsed.data.modules.length !== 0 && (parsed.data.modules.length !== 2 || parsed.data.modules[0]?.module !== 1 || parsed.data.modules[1]?.module !== 2)) throw new ApiError("INTERNAL_ERROR");
    return parsed.data;
  } catch(error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.meta?.["code"] === "22023") throw new ApiError("VALIDATION_ERROR");
    return failure(error);
  }
}
