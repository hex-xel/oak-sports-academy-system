import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {assessChurn,deriveChurnInputs,CHURN_DATASET_VERSION,CHURN_MODEL_VERSION,type ChurnPage,type ChurnEvent} from "@oak/shared";
import {ApiError} from "../../middleware/error-handler.js";
const scenario=z.object({id:z.string().regex(/^SYN-[0-9]{3}$/),name:z.string().min(1).max(100),program:z.string().min(1).max(50),grantedSessions:z.number().int().min(1).max(100),attendance:z.array(z.enum(["Present","Absent","Excused"])).max(100),datasetVersion:z.literal(CHURN_DATASET_VERSION),version:z.number().int().nonnegative(),history:z.array(z.unknown()).max(51),historyTruncated:z.boolean()});
/** Strict browser intent; no browser classification or source histories are accepted. */
export const churnWriteSchema=z.discriminatedUnion("kind",[
 z.object({kind:z.literal("ASSESS"),operationId:z.string().uuid(),expectedVersion:z.number().int().min(0).max(2147483646),confirmed:z.literal(true)}).strict(),
 z.object({kind:z.literal("FOLLOW_UP"),operationId:z.string().uuid(),expectedVersion:z.number().int().min(0).max(2147483646),assessmentVersion:z.number().int().positive(),status:z.enum(["Open","Contacted","Resolved"]),note:z.string().trim().max(1000),confirmed:z.literal(true)}).strict()
]);
/** Read isolated synthetic histories through Admin-only SQL; computes risk on the server. Throws on corrupt source; never reads actual Student tables. */
export async function readChurn(tx:Prisma.TransactionClient):Promise<ChurnPage>{
 const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_synthetic_churn_read() AS value`;
 const sources=z.array(scenario).max(100).parse(rows[0]?.value);
 return {synthetic:true,datasetVersion:CHURN_DATASET_VERSION,modelVersion:CHURN_MODEL_VERSION,trainingSamples:12,items:sources.map(row=>({...row,history:row.history as ChurnEvent[],current:assessChurn(deriveChurnInputs(row))}))};
}
/** Save assessment or manual follow-up atomically with an idempotent receipt/audit. Original operation replays its original payload; stale versions reject. */
export async function writeChurn(tx:Prisma.TransactionClient,id:string,raw:unknown):Promise<ChurnEvent>{
 const intent=churnWriteSchema.parse(raw);
 const source=(await readChurn(tx)).items.find(item=>item.id===id);if(!source)throw new ApiError("VALIDATION_ERROR");
 const payload=intent.kind==="ASSESS"?{kind:intent.kind,assessment:source.current}:{kind:intent.kind,status:intent.status,note:intent.note||null,assessmentVersion:intent.assessmentVersion};
 const [row]=await tx.$queryRaw<Array<{value:{outcome:string;receipt?:ChurnEvent}}>>`SELECT public.oak_synthetic_churn_write(${id},${intent.operationId}::uuid,${intent.expectedVersion}::integer,${JSON.stringify(payload)}::jsonb,${intent.confirmed}) AS value`;
 if(row?.value.outcome!=="OK"||!row.value.receipt)throw new ApiError("ENROLLMENT_CONFLICT");return row.value.receipt;
}
/** Recover only the current Admin's original save receipt; no mutation or automatic replay. */
export async function recoverChurn(tx:Prisma.TransactionClient,operation:string):Promise<{receipt:ChurnEvent|null}>{
 const [row]=await tx.$queryRaw<Array<{value:{receipt:ChurnEvent|null}}>>`SELECT public.oak_synthetic_churn_operation(${operation}::uuid) AS value`;
 if(!row)throw new ApiError("INTERNAL_ERROR");return row.value;
}
