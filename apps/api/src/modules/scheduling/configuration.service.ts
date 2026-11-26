import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { SchedulingResource, SchedulingAvailability, SchedulingConfigurationReceipt,SchedulingAvailabilityPairReceipt } from "@oak/shared";
import { ApiError, SessionContextError } from "../../middleware/error-handler.js";
import { schedulingResourceCreateSchema, schedulingResourceUpdateSchema, schedulingAvailabilitySchema,
  schedulingAvailabilityUpdateSchema, schedulingAvailabilityPairSchema,schedulingResourceQuerySchema, schedulingAvailabilityQuerySchema } from "./scheduling.schemas.js";

const uuid = z.string().uuid();
const kindSchema = z.enum(["coach", "area"]);
const resource = z.object({ id: uuid, displayName: z.string().trim().min(1).max(120), active: z.boolean(),
  version: z.number().int().min(1).max(2_147_483_647) }).strict();
const window = z.object({ id: uuid, coachId: uuid.nullable(), areaId: uuid.nullable(), startsAt: z.string().datetime({ precision: 3 }),
  endsAt: z.string().datetime({ precision: 3 }), version: z.number().int().min(1).max(2_147_483_647) }).strict();
const receiptSchema = z.union([
  z.object({ operationId: uuid, kind: kindSchema, record: resource }).strict(),
  z.object({ operationId: uuid, kind: z.literal("availability"), record: window }).strict(),
]);

async function admin(tx: Prisma.TransactionClient): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ role: string }>>`SELECT u.role FROM public.users u WHERE u.id=public.oak_current_user_id()`;
  if (!rows[0]) throw new SessionContextError();
  if (rows[0].role !== "ADMIN") throw new ApiError("FORBIDDEN");
}
function parseReceipt(value: unknown): SchedulingConfigurationReceipt {
  const parsed = receiptSchema.safeParse(value);
  if (!parsed.success) throw new ApiError("INTERNAL_ERROR");
  const row = parsed.data;
  if (row.kind !== "availability") return row;
  const item = row.record;
  if (Date.parse(item.endsAt) <= Date.parse(item.startsAt)) throw new ApiError("INTERNAL_ERROR");
  if (item.coachId && item.areaId === null) return { ...row, record: { ...item, coachId: item.coachId, areaId: null } };
  if (item.areaId && item.coachId === null) return { ...row, record: { ...item, coachId: null, areaId: item.areaId } };
  throw new ApiError("INTERNAL_ERROR");
}
async function configure(tx: Prisma.TransactionClient, operationId: string, kind: "coach" | "area" | "availability",
  target: string | null, version: number | null, payload: object): Promise<SchedulingConfigurationReceipt> {
  try {
    const rows = await tx.$queryRaw<Array<{ outcome: string; receipt: unknown }>>`SELECT * FROM public.oak_schedule_configure(
      ${operationId}::uuid,${kind}::text,${target}::uuid,${version}::integer,${JSON.stringify(payload)}::jsonb)`;
    if (rows.length !== 1) throw new ApiError("INTERNAL_ERROR");
    if (rows[0]?.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
    if (rows[0]?.outcome === "FORBIDDEN") throw new ApiError("FORBIDDEN");
    if (rows[0]?.outcome !== "OK") throw new ApiError("SCHEDULE_CONFLICT");
    return parseReceipt(rows[0].receipt);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010") {
      if (error.meta?.["code"] === "28000") throw new SessionContextError();
      if (error.meta?.["code"] === "42501") throw new ApiError("FORBIDDEN");
    }
    throw error;
  }
}

/**
 * Create one Admin-managed resource and immutable operation/audit receipt in the caller transaction.
 * @param tx Verified restricted Admin transaction. @param kind Fixed coach/area resource type.
 * @param input Strict operation UUID and display name; no role, active override or credentials.
 * @returns Original receipt on identical replay, even after later revisions.
 * @throws Safe validation/auth/conflict or database errors; caller commits/rolls back all effects.
 */
export async function createSchedulingResource(tx: Prisma.TransactionClient, kind: "coach" | "area", input: unknown): Promise<SchedulingConfigurationReceipt> {
  await admin(tx); kindSchema.parse(kind); const value = schedulingResourceCreateSchema.parse(input);
  return configure(tx, value.operationId, kind, null, null, { displayName: value.displayName });
}
/**
 * Revise a resource with optimistic versioning; deactivation cannot invalidate held/ongoing classes.
 * @param tx Verified restricted Admin transaction. @param kind Coach/area. @param id Actual resource UUID.
 * @param input Stable operation/version/name/active only. @returns Immutable actual receipt; no auto-retry.
 * @throws Safe validation/auth/conflict errors; SQL/audit failures roll back together. No session/paid snapshot is rewritten.
 */
export async function updateSchedulingResource(tx: Prisma.TransactionClient, kind: "coach" | "area", id: string, input: unknown): Promise<SchedulingConfigurationReceipt> {
  await admin(tx); kindSchema.parse(kind); uuid.parse(id); const value = schedulingResourceUpdateSchema.parse(input);
  return configure(tx, value.operationId, kind, id, value.expectedVersion, { displayName: value.displayName, active: value.active });
}
/**
 * Create one explicitly dated resource window; no operating hours are assumed.
 * @param tx Verified restricted Admin transaction. @param input Exactly one resource and canonical UTC interval.
 * @returns Actor-bound original receipt, committed by caller. @throws Safe validation/auth/conflict or SQL errors.
 * @remarks Requires an active resource; no session/assignment/notification/provider mutation.
 */
export async function createSchedulingAvailability(tx: Prisma.TransactionClient, input: unknown): Promise<SchedulingConfigurationReceipt> {
  await admin(tx); const { operationId, ...payload } = schedulingAvailabilitySchema.parse(input);
  return configure(tx, operationId, "availability", null, null, payload);
}
/**
 * Save one common dated availability for the academy coach and selected training area.
 * @param tx Verified restricted Admin transaction. @param input Strict original operation, both IDs and canonical interval.
 * @returns Actor-bound original pair receipt; exact existing windows are reused without duplicates.
 * @throws Safe validation/auth/conflict/SQL errors. Both windows, receipt and audits commit or roll back together; no class is booked.
 */
export async function createSchedulingAvailabilityPair(tx:Prisma.TransactionClient,input:unknown):Promise<SchedulingAvailabilityPairReceipt>{
  await admin(tx);const value=schedulingAvailabilityPairSchema.parse(input);
  try{
    const rows=await tx.$queryRaw<Array<{outcome:string;receipt:unknown}>>`SELECT * FROM public.oak_schedule_availability_pair(
      ${value.operationId}::uuid,${value.coachId}::uuid,${value.areaId}::uuid,${value.startsAt}::text,${value.endsAt}::text)`;
    if(rows.length!==1||!rows[0]) throw new ApiError("INTERNAL_ERROR");
    if(rows[0].outcome==="INVALID") throw new ApiError("VALIDATION_ERROR");
    if(rows[0].outcome==="FORBIDDEN") throw new ApiError("FORBIDDEN");
    if(rows[0].outcome!=="OK") throw new ApiError("SCHEDULE_CONFLICT");
    const parsed=z.object({operationId:uuid,kind:z.literal("availability-pair"),record:z.object({coach:window,area:window}).strict()}).strict().safeParse(rows[0].receipt);
    if(!parsed.success) throw new ApiError("INTERNAL_ERROR");
    const {coach,area}=parsed.data.record;
    if(parsed.data.operationId!==value.operationId||coach.id===area.id||coach.coachId!==value.coachId||coach.areaId!==null
      ||area.areaId!==value.areaId||area.coachId!==null||[coach,area].some(item=>item.startsAt!==value.startsAt||item.endsAt!==value.endsAt)) throw new ApiError("INTERNAL_ERROR");
    return {...parsed.data,record:{coach:{...coach,coachId:value.coachId,areaId:null},area:{...area,areaId:value.areaId,coachId:null}}};
  }catch(error){
    if(error instanceof Prisma.PrismaClientKnownRequestError&&error.code==="P2010"){
      if(error.meta?.["code"]==="28000") throw new SessionContextError();
      if(error.meta?.["code"]==="42501") throw new ApiError("FORBIDDEN");
      if(["40001","40P01","55P03","23505","23514"].includes(String(error.meta?.["code"]))) throw new ApiError("SCHEDULE_CONFLICT");
    }
    throw error;
  }
}
/**
 * Edit a window without moving its resource or uncovering an effective held/ongoing class.
 * @param tx Verified restricted Admin transaction. @param id Actual window UUID.
 * @param input Stable operation/version, same resource and positive canonical interval.
 * @returns Original immutable revision receipt. @throws Safe validation/auth/conflict or SQL errors.
 * @remarks Other explicit covering windows may preserve coverage; no automatic removal or timetable generation.
 */
export async function updateSchedulingAvailability(tx: Prisma.TransactionClient, id: string, input: unknown): Promise<SchedulingConfigurationReceipt> {
  await admin(tx); uuid.parse(id); const { operationId, expectedVersion, ...payload } = schedulingAvailabilityUpdateSchema.parse(input);
  return configure(tx, operationId, "availability", id, expectedVersion, payload);
}
/**
 * Read a bounded Admin-only resource page using stable UUID keyset order.
 * @param tx Verified restricted Admin transaction. @param kind Fixed coach/area table selection.
 * @param input Strict bounded limit/cursor/name/active filter. @returns Curated profiles and next cursor, no private actor fields.
 * @throws Safe validation/auth/conflict or SQL errors. Read-only; no implicit initialization or session renewal.
 */
export async function listSchedulingResources(tx: Prisma.TransactionClient, kind: "coach" | "area", input: unknown = {}): Promise<{ items: SchedulingResource[]; nextCursor: string | null }> {
  await admin(tx); kindSchema.parse(kind); const value = schedulingResourceQuerySchema.parse(input);
  if (value.cursor) {
    const found = kind === "coach" ? await tx.schedulingCoach.findUnique({ where: { id: value.cursor } })
      : await tx.trainingArea.findUnique({ where: { id: value.cursor } });
    if (!found) throw new ApiError("SCHEDULE_CONFLICT");
  }
  const args = { where: { ...(value.cursor ? { id: { gt: value.cursor } } : {}),
    ...(value.search ? { displayName: { contains: value.search, mode: "insensitive" as const } } : {}),
    ...(value.active ? { active: value.active === "true" } : {}) }, orderBy: { id: "asc" as const }, take: value.limit + 1,
    select: { id: true, displayName: true, active: true, version: true } } as const;
  const items = kind === "coach" ? await tx.schedulingCoach.findMany(args) : await tx.trainingArea.findMany(args);
  return { items: items.slice(0, value.limit), nextCursor: items.length > value.limit ? items[value.limit - 1]?.id ?? null : null };
}
/**
 * Read Admin-only windows overlapping a bounded Manila date range, including the complete final date.
 * @param tx Verified restricted Admin transaction. @param input Strict range/one optional resource/limit/cursor.
 * @returns Curated canonical UTC intervals and stable next cursor; no private actor metadata.
 * @throws Safe validation/auth/conflict or SQL errors. Read-only; no background session renewal.
 */
export async function listSchedulingAvailability(tx: Prisma.TransactionClient, input: unknown): Promise<{ items: SchedulingAvailability[]; nextCursor: string | null }> {
  await admin(tx); const value = schedulingAvailabilityQuerySchema.parse(input);
  if (value.cursor && !await tx.schedulingAvailability.findUnique({ where: { id: value.cursor } })) throw new ApiError("SCHEDULE_CONFLICT");
  const from = new Date(`${value.from}T00:00:00.000+08:00`);
  const to = new Date(new Date(`${value.to}T00:00:00.000+08:00`).getTime() + 86_400_000);
  const rows = await tx.schedulingAvailability.findMany({ where: { startsAt: { lt: to }, endsAt: { gt: from },
    ...(value.coachId ? { coachId: value.coachId } : {}), ...(value.areaId ? { areaId: value.areaId } : {}),
    ...(value.cursor ? { id: { gt: value.cursor } } : {}) }, orderBy: { id: "asc" }, take: value.limit + 1,
    select: { id: true, coachId: true, areaId: true, startsAt: true, endsAt: true, version: true } });
  const items = rows.slice(0, value.limit).map(row => {
    const { startsAt, endsAt, ...rest } = row;
    const receipt = parseReceipt({ operationId: row.id, kind: "availability", record: { ...rest, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() } });
    if (receipt.kind !== "availability") throw new ApiError("INTERNAL_ERROR");
    return receipt.record;
  });
  return { items, nextCursor: rows.length > value.limit ? items.at(-1)?.id ?? null : null };
}

/** Atomically edit both explicitly reviewed availability windows; stale versions or either resource coverage failure roll back the entire edit. */
export async function updateSchedulingAvailabilityPair(tx:Prisma.TransactionClient,input:unknown):Promise<SchedulingAvailabilityPairReceipt>{
 await admin(tx);
 const value=z.object({operationId:uuid,coachId:uuid,areaId:uuid,coachWindowId:uuid,areaWindowId:uuid,
  coachVersion:z.number().int().positive(),areaVersion:z.number().int().positive(),startsAt:z.string().datetime(),endsAt:z.string().datetime()}).strict().parse(input);
 const rows=await tx.$queryRaw<Array<{outcome:string;receipt:unknown}>>`SELECT * FROM public.oak_schedule_availability_pair_edit(
  ${value.operationId}::uuid,${value.coachWindowId}::uuid,${value.areaWindowId}::uuid,${value.coachVersion}::integer,${value.areaVersion}::integer,${value.startsAt}::text,${value.endsAt}::text)`;
 if(rows[0]?.outcome!=="OK")throw new ApiError(rows[0]?.outcome==="INVALID"?"VALIDATION_ERROR":"SCHEDULE_CONFLICT");
 const parsed=z.object({operationId:uuid,kind:z.literal("availability-pair"),record:z.object({coach:window,area:window}).strict()}).strict().parse(rows[0].receipt);
 const {coach,area}=parsed.record;
 if(parsed.operationId!==value.operationId||coach.id!==value.coachWindowId||area.id!==value.areaWindowId||coach.coachId!==value.coachId||area.areaId!==value.areaId
  ||coach.version!==value.coachVersion+1||area.version!==value.areaVersion+1||[coach,area].some(row=>row.startsAt!==value.startsAt||row.endsAt!==value.endsAt))throw new ApiError("INTERNAL_ERROR");
 return {...parsed,record:{coach:{...coach,coachId:value.coachId,areaId:null},area:{...area,areaId:value.areaId,coachId:null}}};
}
