import {Prisma} from "@prisma/client";
import {z} from "zod";
import {moduleEvaluationGuidance,type OwnModuleChecklistPage,type ModuleChecklistReceipt,type AdminModuleChecklistPage,type OwnModuleNextStep,type ModuleNextStepReceipt,type AdminModule3ChecklistContext} from "@oak/shared";
import {ApiError,SessionContextError} from "../../middleware/error-handler.js";
import {recordModuleChecklistSchema,recordModule3ChecklistSchema,chooseModuleNextStepSchema} from "./module-evaluation.schemas.js";

const uuid=z.string().uuid();
const instant=z.string().datetime({precision:3}).refine(value=>Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value);
const module3Context=z.object({studentId:uuid,version:z.number().int().min(0).max(2147483647),canRecord:z.boolean(),hasMore:z.boolean(),retrievedAt:instant,
  appointments:z.array(z.object({id:uuid,version:z.number().int().min(1).max(2147483647),startsAt:instant,endsAt:instant}).strict()).max(20)}).strict()
  .refine(value=>new Set(value.appointments.map(item=>item.id)).size===value.appointments.length
    &&value.appointments.every((item,index)=>item.startsAt<item.endsAt&&item.endsAt<=value.retrievedAt
      &&(index===0||`${value.appointments[index-1]!.endsAt}/${value.appointments[index-1]!.id}`>`${item.endsAt}/${item.id}`))
    &&(!value.canRecord||value.appointments.length>0&&value.version<2147483647));

/** Read bounded elapsed appointment choices for a selected Student's Module 3 editor.
 * @param tx Verified Admin transaction. @param studentId Selected Student UUID.
 * @returns Validated advisory booking/version context; no application/member/payment evidence.
 * @throws Safe session/permission/validation/integrity errors. Reads do not record results or acknowledge notifications.
 */
export async function readAdminModule3Checklist(tx:Prisma.TransactionClient,studentId:string):Promise<AdminModule3ChecklistContext>{
  const target=uuid.parse(studentId).toLowerCase();
  try{
    const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_module_3_checklist_editor(${target}::uuid) AS value`;
    const result=module3Context.safeParse(rows[0]?.value);
    if(rows.length!==1||!result.success||result.data.studentId!==target) throw new ApiError("INTERNAL_ERROR");
    return result.data;
  }catch(error){return writeFailure(error);}
}
const row=z.object({id:uuid,module:z.union([z.literal(1),z.literal(2),z.literal(3)]),attempt:z.number().int().positive(),
  checklistVersion:z.string().min(1).max(80),checklist:z.array(z.object({id:z.string().min(1).max(40),label:z.string().min(1).max(200)}).strict()).min(1).max(30),
  demonstratedCriterionIds:z.array(z.string().min(1).max(40)).max(30),result:z.enum(["Passed","Needs improvement"]),
  remarks:z.string().min(1).max(1000).nullable(),recordedAt:instant}).strict().refine(value=>{
    const ids=new Set(value.checklist.map(item=>item.id));
    return ids.size===value.checklist.length&&new Set(value.demonstratedCriterionIds).size===value.demonstratedCriterionIds.length
      &&value.demonstratedCriterionIds.every(id=>ids.has(id));
  });
const page=z.object({studentId:uuid,retrievedAt:instant,items:z.array(row).max(50),nextCursor:uuid.nullable()}).strict();
const query=z.object({cursor:uuid.optional(),limit:z.number().int().min(1).max(50).default(20),attemptId:uuid.optional()}).strict()
  .refine(value=>!(value.cursor&&value.attemptId));
const receipt=z.object({operationId:uuid,studentId:uuid,module:z.union([z.literal(1),z.literal(2),z.literal(3)]),attemptId:uuid,
  attempt:z.number().int().min(1).max(2147483647)}).strict();
const nextStepReceipt=z.object({studentId:uuid,attemptId:uuid,operationId:uuid,choice:z.enum(["proceed","repeat"]),
  version:z.number().int().min(1).max(2147483647),recordedAt:instant}).strict();
const nextStepState=z.object({studentId:uuid,attemptId:uuid,canChoose:z.boolean(),version:z.number().int().min(0).max(2147483647),choice:nextStepReceipt.nullable()})
  .strict().refine(value=>value.choice===null ? value.version===0 : value.choice.studentId===value.studentId&&value.choice.attemptId===value.attemptId&&value.choice.version===value.version);

/**
 * Read one current own preference; foreign/missing attempts are uniformly empty and unavailable.
 * @param tx Verified Student transaction. @param attemptId Requested result UUID, with ownership independently derived in SQL.
 * @returns Current saved preference and advisory availability. @throws Safe session/access/validation/integrity errors. No mutation or acknowledgement.
 */
export async function readOwnModuleNextStep(tx:Prisma.TransactionClient,attemptId:string):Promise<OwnModuleNextStep>{
  const attempt=uuid.parse(attemptId).toLowerCase();
  try{
    const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_module_checklist_choice_read(${attempt}::uuid) AS value`;
    const result=nextStepState.safeParse(rows[0]?.value);
    if(rows.length!==1||!result.success||result.data.attemptId!==attempt) throw new ApiError("INTERNAL_ERROR");
    return result.data;
  }catch(error){return writeFailure(error);}
}

/**
 * Save/revise the Student's explicit proceed/repeat preference on their latest valid assessment.
 * @param tx Authenticated Student transaction. @param attemptId Own result UUID. @param input Original operation/version/choice/confirmation.
 * @returns Immutable original preference receipt. @throws Safe validation/access/stale errors.
 * @remarks Commits choice and audit together; never creates training, an application, payment, session debit or belt.
 */
export async function chooseOwnModuleNextStep(tx:Prisma.TransactionClient,attemptId:string,input:unknown):Promise<ModuleNextStepReceipt>{
  const attempt=uuid.parse(attemptId).toLowerCase(),value=chooseModuleNextStepSchema.parse(input);
  try{
    const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_module_checklist_choice(${attempt}::uuid,
      ${value.operationId}::uuid,${value.expectedVersion}::integer,${value.choice}::text,${value.confirmed}::boolean) AS value`;
    const result=z.discriminatedUnion("outcome",[z.object({outcome:z.literal("OK"),receipt:nextStepReceipt}).strict(),
      z.object({outcome:z.enum(["INVALID","CONFLICT"])}).strict()]).safeParse(rows[0]?.value);
    if(rows.length!==1||!result.success) throw new ApiError("INTERNAL_ERROR");
    if(result.data.outcome==="INVALID") throw new ApiError("VALIDATION_ERROR");
    if(result.data.outcome!=="OK") throw new ApiError("ENROLLMENT_CONFLICT");
    const saved=result.data.receipt;
    if(saved.attemptId!==attempt||saved.operationId!==value.operationId||saved.choice!==value.choice||saved.version!==value.expectedVersion+1) throw new ApiError("INTERNAL_ERROR");
    return saved;
  }catch(error){return writeFailure(error);}
}

/**
 * Recover only the current Student's immutable original preference.
 * @param tx Verified Student transaction. @param operationId Original confirmed intent UUID.
 * @returns Original receipt, or null uniformly for missing/foreign operations. @throws Safe session/access/validation/integrity errors. Reads only.
 */
export async function recoverOwnModuleNextStep(tx:Prisma.TransactionClient,operationId:string):Promise<ModuleNextStepReceipt|null>{
  const operation=uuid.parse(operationId).toLowerCase();
  try{
    const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_module_checklist_choice_operation(${operation}::uuid) AS value`;
    if(rows.length!==1) throw new ApiError("INTERNAL_ERROR");if(rows[0]?.value===null) return null;
    const result=nextStepReceipt.safeParse(rows[0]?.value);
    if(!result.success||result.data.operationId!==operation) throw new ApiError("INTERNAL_ERROR");return result.data;
  }catch(error){return writeFailure(error);}
}
const adminQuery=z.object({cursor:uuid.optional(),limit:z.number().int().min(1).max(50).default(20)}).strict();
const adminPage=page.extend({eligibleStudent:z.boolean(),modules:z.array(z.object({module:z.union([z.literal(1),z.literal(2)]),
  version:z.number().int().min(0).max(2147483647),qualifyingPresentSessions:z.number().int().min(0).max(10),canRecord:z.boolean()}).strict()).length(2)})
  .refine(value=>value.modules[0]?.module===1&&value.modules[1]?.module===2
    &&value.modules.every(item=>item.canRecord===(value.eligibleStudent&&item.qualifyingPresentSessions===10&&item.version<2147483647)));

/**
 * Read authorized editor hints and private checklist history for an Admin-selected Student.
 * @param tx Verified Admin transaction. @param studentId Route-selected Student UUID.
 * @param input Bounded limit and optional Student-scoped history cursor.
 * @returns Current attempt versions, up to ten unused Present sources per module and saved result history.
 * @throws Safe authorization/query/integrity errors. Read hints are advisory; saving independently rechecks eligibility.
 */
export async function readAdminModuleChecklists(tx:Prisma.TransactionClient,studentId:string,input:unknown):Promise<AdminModuleChecklistPage>{
  const target=uuid.parse(studentId).toLowerCase(),value=adminQuery.parse(input);
  try{
    const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_module_checklist_admin(${target}::uuid,
      ${value.cursor??null}::uuid,${value.limit}::integer) AS value`;
    const result=adminPage.safeParse(rows[0]?.value);
    if(rows.length!==1||!result.success) throw new ApiError("INTERNAL_ERROR");
    const output=result.data,key=(item:{recordedAt:string;id:string})=>`${item.recordedAt}/${item.id}`;
    if(output.studentId!==target||output.items.length>value.limit||new Set(output.items.map(item=>item.id)).size!==output.items.length
      ||output.items.some((item,index)=>item.recordedAt>output.retrievedAt||index>0&&key(output.items[index-1]!)<=key(item))
      ||output.nextCursor!==null&&output.nextCursor!==output.items.at(-1)?.id) throw new ApiError("INTERNAL_ERROR");
    return {...output,items:output.items.map(item=>({...item,guidance:moduleEvaluationGuidance(item.module,item.result)}))};
  }catch(error){return writeFailure(error);}
}

function writeFailure(error:unknown):never{
  if(error instanceof Prisma.PrismaClientKnownRequestError&&error.code==="P2010"){
    const code=String(error.meta?.["code"]);
    if(code==="28000") throw new SessionContextError();
    if(code==="42501") throw new ApiError("FORBIDDEN");
    if(code==="22023") throw new ApiError("VALIDATION_ERROR");
    if(["40001","40P01","55P03","23505","23514"].includes(code)) throw new ApiError("ENROLLMENT_CONFLICT");
  }
  throw error;
}

/**
 * Save an Admin's confirmed Module 1/2 checklist through the atomic audited writer.
 * @param tx Verified authenticated transaction. @param studentId Route-selected Student UUID.
 * @param input Strict original operation/version, module curriculum, explicit result and optional remarks.
 * @returns Original immutable receipt, including on exact replay. Commit before acknowledging success.
 * @throws Safe validation/permission/session/not-ready or stale conflict errors; no automatic retry/provider calls.
 */
export async function recordModuleChecklist(tx:Prisma.TransactionClient,studentId:string,input:unknown):Promise<ModuleChecklistReceipt>{
  const target=uuid.parse(studentId).toLowerCase(),value=recordModuleChecklistSchema.parse(input);
  if(value.module===3) throw new ApiError("VALIDATION_ERROR");
  try{
    const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_module_checklist_record(
      ${target}::uuid,${value.operationId}::uuid,${value.expectedVersion}::integer,${value.module}::integer,
      ${value.checklistVersion}::text,${value.demonstratedCriterionIds}::text[],${value.result}::text,
      ${value.remarks??null}::text,${value.confirmed}::boolean) AS value`;
    const result=z.discriminatedUnion("outcome",[
      z.object({outcome:z.literal("OK"),attemptId:uuid,attempt:z.number().int().positive(),replayed:z.boolean()}).strict(),
      z.object({outcome:z.enum(["INVALID","CONFLICT","NOT_READY"])}).strict(),
    ]).safeParse(rows[0]?.value);
    if(rows.length!==1||!result.success) throw new ApiError("INTERNAL_ERROR");
    if(result.data.outcome==="INVALID") throw new ApiError("VALIDATION_ERROR");
    if(result.data.outcome!=="OK") throw new ApiError("ENROLLMENT_CONFLICT");
    if(result.data.attempt!==value.expectedVersion+1) throw new ApiError("INTERNAL_ERROR");
    return receipt.parse({operationId:value.operationId,studentId:target,module:value.module,attemptId:result.data.attemptId,attempt:result.data.attempt});
  }catch(error){return writeFailure(error);}
}

/**
 * Save an explicit Module 3 checklist bound to a versioned elapsed evaluation appointment.
 * @param tx Verified Admin transaction. @param studentId Selected Student. @param input Strict confirmed appointment/checklist intent.
 * @returns Immutable receipt after SQL validates booking, application, progress and original replay.
 * @throws Safe validation, permission, expired-session or conflict errors; no automatic retries.
 * @remarks Result, evidence, compatible evaluation, own notification and audit commit together; no paid-session or belt grant.
 */
export async function recordModule3Checklist(tx:Prisma.TransactionClient,studentId:string,input:unknown):Promise<ModuleChecklistReceipt>{
  const target=uuid.parse(studentId).toLowerCase(),value=recordModule3ChecklistSchema.parse(input);
  try{
    const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_module_3_checklist_record(
      ${target}::uuid,${value.operationId}::uuid,${value.expectedVersion}::integer,${value.appointmentId}::uuid,
      ${value.appointmentVersion}::integer,${value.checklistVersion}::text,${value.demonstratedCriterionIds}::text[],
      ${value.result}::text,${value.remarks??null}::text,${value.confirmed}::boolean) AS value`;
    const result=z.discriminatedUnion("outcome",[
      z.object({outcome:z.literal("OK"),attemptId:uuid,attempt:z.number().int().min(1).max(2147483647),replayed:z.boolean()}).strict(),
      z.object({outcome:z.enum(["INVALID","CONFLICT","NOT_READY"])}).strict(),
    ]).safeParse(rows[0]?.value);
    if(rows.length!==1||!result.success) throw new ApiError("INTERNAL_ERROR");
    if(result.data.outcome==="INVALID") throw new ApiError("VALIDATION_ERROR");
    if(result.data.outcome!=="OK") throw new ApiError("ENROLLMENT_CONFLICT");
    if(result.data.attempt!==value.expectedVersion+1) throw new ApiError("INTERNAL_ERROR");
    return receipt.parse({operationId:value.operationId,studentId:target,module:3,attemptId:result.data.attemptId,attempt:result.data.attempt});
  }catch(error){return writeFailure(error);}
}

/**
 * Recover only the current Admin's committed original operation without replaying a write.
 * @param tx Verified authenticated transaction. @param operationId Original intent UUID.
 * @returns Original safe receipt, or null uniformly for missing/another actor's operation.
 * @throws Safe permission/session/query/integrity errors. No result, notification or audit is inserted.
 */
export async function recoverModuleChecklist(tx:Prisma.TransactionClient,operationId:string):Promise<ModuleChecklistReceipt|null>{
  const operation=uuid.parse(operationId).toLowerCase();
  try{
    const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_module_checklist_operation(${operation}::uuid) AS value`;
    if(rows.length!==1) throw new ApiError("INTERNAL_ERROR");
    if(rows[0]?.value===null) return null;
    const result=receipt.safeParse(rows[0]?.value);
    if(!result.success||result.data.operationId!==operation) throw new ApiError("INTERNAL_ERROR");
    return result.data;
  }catch(error){return writeFailure(error);}
}

/**
 * Read the verified Student's immutable results/notifications or one own result.
 * @param tx Authenticated transaction; SQL derives the Student without an owner selector.
 * @param input Bounded limit, optional own cursor, or one result ID (foreign/missing returns empty).
 * @returns Frozen checklist, explicit outcome and advisory guidance; no package or belt authority.
 * @throws Safe session/permission/query/integrity/database errors. Reads only; does not mark notifications seen.
 */
export async function readOwnModuleChecklists(tx:Prisma.TransactionClient,input:unknown):Promise<OwnModuleChecklistPage>{
  const value=query.parse(input);
  try{
    const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_module_checklist_own(
      ${value.cursor??null}::uuid,${value.limit}::integer,${value.attemptId??null}::uuid) AS value`;
    const parsed=page.safeParse(rows[0]?.value);
    if(rows.length!==1||!parsed.success) throw new ApiError("INTERNAL_ERROR");
    const output=parsed.data;
    const key=(item:{recordedAt:string;id:string})=>`${item.recordedAt}/${item.id}`;
    if(output.items.length>value.limit||new Set(output.items.map(item=>item.id)).size!==output.items.length
      ||output.items.some((item,index)=>item.recordedAt>output.retrievedAt||index>0&&key(output.items[index-1]!)<=key(item)
        ||value.attemptId!==undefined&&item.id!==value.attemptId)
      ||output.nextCursor!==null&&output.nextCursor!==output.items.at(-1)?.id
      ||value.attemptId!==undefined&&(output.items.length>1||output.nextCursor!==null)) throw new ApiError("INTERNAL_ERROR");
    return {...output,items:output.items.map(item=>({...item,guidance:moduleEvaluationGuidance(item.module,item.result)}))};
  }catch(error){
    if(error instanceof Prisma.PrismaClientKnownRequestError&&error.code==="P2010"){
      const code=error.meta?.["code"];
      if(code==="28000") throw new SessionContextError();
      if(code==="42501") throw new ApiError("FORBIDDEN");
      if(code==="22023") throw new ApiError("VALIDATION_ERROR");
    }
    throw error;
  }
}
