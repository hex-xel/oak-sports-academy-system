import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { PaymentDestinationSnapshot,RenewalCheckout,RenewalDecisionPreview,RenewalDecisionReceipt,RenewalPayment,StudentRenewalProgress } from "@oak/shared";
import { ApiError,SessionContextError } from "../../middleware/error-handler.js";
import { renewalCheckoutSchema,renewalDecisionSchema,renewalPaymentSchema } from "./renewal.schemas.js";
import { renewalEligibility,renewalMonthEnd } from "./renewal.rules.js";
const uuid=z.string().uuid().transform(value=>value.toLowerCase());
const integer=z.number().int().min(0).max(2147483647),version=integer.min(1);
const instant=z.string().datetime({precision:3}).refine(v=>Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v);
const moduleNumber=z.union([z.literal(1),z.literal(2)]);
const moduleRow=z.object({module:moduleNumber,version,state:z.enum(["InProgress","Completed"]),completedAt:instant.nullable()}).strict().refine(r=>(r.state==="Completed")===(r.completedAt!==null));
const code=z.enum(["MODULE_1_GROUP_RENEWAL","MODULE_2_GROUP_RENEWAL","EXPERIENCED_GROUP_RENEWAL","EXPERIENCED_ELITE_RENEWAL"]);
const offer=z.object({id:uuid,version,code,amountDueCentavos:integer.min(1),currency:z.literal("PHP"),includesUniform:z.literal(false),paidSessions:z.literal(8),bonusSessions:z.literal(2),enabled:z.literal(true)}).strict();
const program=z.enum(["kyorugi","poomsae","mixed"]).nullable();
const preferences={frequency:z.union([z.literal(2),z.literal(3)]),availability:z.enum(["weekday","weekend"])};
const destinationEntry=z.object({payeeName:z.string().trim().min(1).max(200),assetVersion:z.string().regex(/^[0-9a-f]{64}$/)}).strict();
const destination=z.object({mode:z.enum(["synthetic","live"]),gcash:destinationEntry,qrPh:destinationEntry}).strict();
const pack=z.object({id:uuid,enrollmentId:uuid,cycle:integer,kind:z.enum(["FIRST","RENEWAL"]),module:moduleNumber.nullable(),program,...preferences,baseSessions:z.literal(10),
 redeemedMedicalSessions:integer.max(2147483637),totalSessions:integer.min(10),usedSessions:integer,remainingSessions:integer,reservedSessions:integer,
 startsAt:instant,endsAt:instant,timezone:z.literal("Asia/Manila")}).strict().refine(r=>r.totalSessions===10+r.redeemedMedicalSessions&&r.usedSessions+r.remainingSessions===r.totalSessions&&
 r.reservedSessions<=r.remainingSessions&&r.endsAt>r.startsAt&&(r.kind==="FIRST"?r.cycle===0&&r.redeemedMedicalSessions===0:r.cycle>0)&&(r.module===null?r.program!==null:r.program===null));
const eligibility=z.object({eligible:z.boolean(),reason:z.enum(["Expired","Exhausted","ExpiredAndExhausted","TooEarly","NoPackage"])}).strict();
const state=z.object({studentId:uuid,retrievedAt:instant,currentPackage:pack.nullable(),currentPackageVersion:version.nullable(),progressVersion:version,
 modules:z.array(moduleRow).max(2),eligibility,hasPendingPayment:z.boolean(),regularTransitionAvailable:z.boolean().default(false),repeatModule1Available:z.boolean().default(false),availableMedicalCredits:integer.max(2147483637),offers:z.array(offer).max(2)}).strict();
const quote=z.object({id:uuid,operationId:uuid,purpose:z.literal("RENEWAL"),predecessorPackageId:uuid,currentPackageVersion:version,progressVersion:version,offer,
 module:moduleNumber.nullable(),program,...preferences,estimatedMedicalCredits:integer.max(2147483637),destination,createdAt:instant}).strict().refine(r=>
 (r.offer.code==="EXPERIENCED_GROUP_RENEWAL"||r.offer.code==="EXPERIENCED_ELITE_RENEWAL")?r.module===null&&r.program!==null:r.program===null&&r.module===(r.offer.code==="MODULE_1_GROUP_RENEWAL"?1:2));
async function student(tx:Prisma.TransactionClient):Promise<string>{
 const rows=await tx.$queryRaw<Array<{id:string;role:string}>>`SELECT id,role FROM public.users WHERE id=public.oak_current_user_id()`;
 if(!rows[0])throw new SessionContextError();if(rows[0].role!=="STUDENT")throw new ApiError("FORBIDDEN");return rows[0].id;
}
function failure(error:unknown):never{
 if(error instanceof Prisma.PrismaClientKnownRequestError&&error.code==="P2010"){
  const c=error.meta?.["code"];if(c==="28000")throw new SessionContextError();if(c==="42501")throw new ApiError("FORBIDDEN");
  if(["40001","40P01","55P03","23505","23514","22003"].includes(String(c)))throw new ApiError("ENROLLMENT_CONFLICT");
 }throw error;
}
function quoteReceipt(value:unknown):RenewalCheckout{const parsed=quote.safeParse(value);if(!parsed.success)throw new ApiError("INTERNAL_ERROR");return parsed.data;}
/**
 * Read own current package, assessed modules, prospective fee and unreserved credit estimate.
 * @param tx Verified restricted Student transaction; clock and source authority are SQL-owned.
 * @returns Curated progress; eligibility describes expiry/exhaustion separately from hasPendingPayment.
 * @throws Safe auth/integrity/database errors. Lazily initializes only missing approved offer defaults; never claims/activates/spends.
 */
export async function getRenewalEligibility(tx:Prisma.TransactionClient):Promise<StudentRenewalProgress>{
 const userId=await student(tx);
 try{
  const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_renewal_eligibility() AS value`;
  const parsed=state.safeParse(rows[0]?.value);if(rows.length!==1||!parsed.success||parsed.data.studentId!==userId)throw new ApiError("INTERNAL_ERROR");
  const r=parsed.data;const expected=renewalEligibility(r.currentPackage,r.retrievedAt);
  if(r.eligibility.eligible!==expected.eligible||r.eligibility.reason!==expected.reason||
   (r.currentPackage===null?r.currentPackageVersion!==null||r.offers.length!==0:r.currentPackageVersion!==r.currentPackage.cycle+1)||
   r.modules.length!==0&&(r.modules.length!==2||r.modules[0]?.module!==1||r.modules[1]?.module!==2||r.modules[1]?.state==="Completed"&&r.modules[0]?.state!=="Completed"))throw new ApiError("INTERNAL_ERROR");
  if(r.regularTransitionAvailable&&(r.currentPackage?.module===null||r.modules.some(item=>item.state!=="Completed")||r.modules.length!==2))throw new ApiError("INTERNAL_ERROR");
  if(r.repeatModule1Available&&(r.regularTransitionAvailable||r.currentPackage===null||r.currentPackage.module===null||r.modules[0]?.state!=="Completed"))throw new ApiError("INTERNAL_ERROR");
  if(r.currentPackage){const expectedCode=r.regularTransitionAvailable||r.currentPackage.module===null?"EXPERIENCED_GROUP_RENEWAL":r.repeatModule1Available?"MODULE_1_GROUP_RENEWAL":r.modules[0]?.state==="Completed"?"MODULE_2_GROUP_RENEWAL":"MODULE_1_GROUP_RENEWAL";
   if(r.offers.some(o=>o.code!==expectedCode&&!((r.regularTransitionAvailable||r.currentPackage?.module===null)&&o.code==="EXPERIENCED_ELITE_RENEWAL"))||r.currentPackage.module!==null&&r.modules.length!==2||r.currentPackage.module===null&&r.modules.length!==0)throw new ApiError("INTERNAL_ERROR");}
  if(new Set(r.offers.map(o=>o.id)).size!==r.offers.length||new Set(r.offers.map(o=>o.code)).size!==r.offers.length)throw new ApiError("INTERNAL_ERROR");
  return r;
 }catch(error){return failure(error);}
}
/**
 * Freeze one own quote under the shared Student and operation gates; compare package/progress/offer versions.
 * @param tx Verified restricted Student transaction. @param input Strict choices/versions/stable operation; no module/price/credit authority.
 * @param destination Server-read QR metadata or null when unavailable; original replay remains recoverable after rotation/outage.
 * @returns Original immutable quote for exact actor/intent replay. Generic audit commits atomically on first creation.
 * @throws Safe validation/auth/conflict/destination errors. No payment, reservation, package or redemption is created.
 */
export async function createRenewalCheckout(tx:Prisma.TransactionClient,input:unknown,destination:PaymentDestinationSnapshot|null):Promise<RenewalCheckout>{
 const request=renewalCheckoutSchema.parse(input);await student(tx);
 const selectedProgram="program" in request?request.program:null;
 const trusted=destination===null?null:destinationSchema(destination);
 try{
  const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_renewal_checkout(${request.operationId}::uuid,${request.offerId}::uuid,${request.offerVersion}::integer,
   ${request.expectedCurrentPackageVersion}::integer,${request.expectedProgressVersion}::integer,${request.frequency}::integer,${request.availability}::text,${selectedProgram}::text,${trusted===null?null:JSON.stringify(trusted)}::jsonb) AS value`;
  const parsed=z.object({outcome:z.enum(["OK","INVALID","CONFLICT","DESTINATION"]),receipt:z.unknown().optional()}).strict().safeParse(rows[0]?.value);
  if(rows.length!==1||!parsed.success)throw new ApiError("INTERNAL_ERROR");
  if(parsed.data.outcome==="INVALID")throw new ApiError("VALIDATION_ERROR");if(parsed.data.outcome==="DESTINATION")throw new ApiError("PAYMENT_DESTINATION_UNAVAILABLE");if(parsed.data.outcome!=="OK")throw new ApiError("ENROLLMENT_CONFLICT");
  const r=quoteReceipt(parsed.data.receipt);
  if(r.operationId!==request.operationId||r.offer.id!==request.offerId||r.offer.version!==request.offerVersion||r.currentPackageVersion!==request.expectedCurrentPackageVersion||r.progressVersion!==request.expectedProgressVersion||r.frequency!==request.frequency||r.availability!==request.availability||r.program!==(selectedProgram))throw new ApiError("INTERNAL_ERROR");
  return r;
 }catch(error){return failure(error);}
}
function destinationSchema(value:PaymentDestinationSnapshot):PaymentDestinationSnapshot{const parsed=destination.safeParse(value);if(!parsed.success)throw new ApiError("PAYMENT_DESTINATION_UNAVAILABLE");return parsed.data;}
/**
 * Recover only the verified Student's original checkout operation, independently of current package/module/fee state.
 * @param tx Verified restricted Student transaction. @param operationId UUID of the original quote intent.
 * @returns Frozen quote or null uniformly for foreign/missing operations; no new operation or writes.
 * @throws Safe auth/validation/integrity/database errors; never returns another Student's receipt.
 */
export async function recoverRenewalCheckout(tx:Prisma.TransactionClient,operationId:string):Promise<RenewalCheckout|null>{
 await student(tx);const id=uuid.parse(operationId);
 try{const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_renewal_checkout_operation(${id}::uuid) AS value`;
  if(rows.length!==1)throw new ApiError("INTERNAL_ERROR");if(rows[0]?.value===null)return null;const r=quoteReceipt(rows[0]?.value);if(r.operationId!==id)throw new ApiError("INTERNAL_ERROR");return r;
 }catch(error){return failure(error);}
}

const submittedPayment=z.object({id:uuid,checkoutId:uuid,operationId:uuid,purpose:z.literal("RENEWAL"),version:z.literal(1),status:z.literal("Pending"),
 method:z.enum(["gcash","qr_ph"]),amountSentCentavos:integer.min(1),reference:z.string().min(1).max(100).regex(/^[\x20-\x7e]+$/),receiptId:uuid,
 createdAt:instant,decidedAt:z.null(),reason:z.null()}).strict();
function submissionReceipt(value:unknown):RenewalPayment{
 const parsed=submittedPayment.safeParse(value);if(!parsed.success)throw new ApiError("INTERNAL_ERROR");return parsed.data;
}
const currentPayment=submittedPayment.extend({version,status:z.enum(["Pending","Confirmed","Rejected"]),decidedAt:instant.nullable(),reason:z.string().trim().min(1).max(300).nullable()})
 .refine(p=>p.status==="Pending"?p.version===1&&p.decidedAt===null&&p.reason===null:p.version===2&&p.decidedAt!==null);
/**
 * Atomically submit an exact own renewal payment and attach Ready evidence under the shared Student gate.
 * @param tx Verified restricted Student transaction; caller controls commit/rollback.
 * @param input Strict stable operation, checkout, amount, method, reference and receipt; no owner/module/credit authority.
 * @param configuredDestination Trusted current server configuration, or null during outage; existing replay ignores rotation.
 * @returns Original Pending submission acknowledgement on identical normalized intent, even after a later decision.
 * @throws Safe auth/validation/amount/reference/destination/conflict errors. Claim, attachment and audit roll back together;
 * never activates a package, changes account approval, reserves medical credits or performs provider I/O.
 */
export async function submitRenewalPayment(tx:Prisma.TransactionClient,input:unknown,configuredDestination:PaymentDestinationSnapshot|null):Promise<RenewalPayment>{
 const request=renewalPaymentSchema.parse(input);await student(tx);
 // Legacy submissions can replay their original operation, but new claims use QR Ph.
 if(request.method!=="qr_ph" && !(await recoverRenewalPayment(tx,request.operationId))){
  throw new ApiError("VALIDATION_ERROR");
 }
 const trusted=configuredDestination===null?null:destinationSchema(configuredDestination);
 try{
  const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_renewal_submit(${request.operationId}::uuid,${request.checkoutId}::uuid,${request.method}::text,
   ${request.amountSentCentavos}::integer,${request.reference}::text,${request.receiptId}::uuid,${trusted===null?null:JSON.stringify(trusted)}::jsonb) AS value`;
  const parsed=z.object({outcome:z.enum(["OK","INVALID","CONFLICT","AMOUNT","REFERENCE","DESTINATION"]),receipt:z.unknown().optional()}).strict().safeParse(rows[0]?.value);
  if(rows.length!==1||!parsed.success)throw new ApiError("INTERNAL_ERROR");
  switch(parsed.data.outcome){
   case "INVALID":throw new ApiError("VALIDATION_ERROR");case "AMOUNT":throw new ApiError("PAYMENT_AMOUNT_MISMATCH");
   case "REFERENCE":throw new ApiError("PAYMENT_REFERENCE_UNAVAILABLE");case "DESTINATION":throw new ApiError("PAYMENT_DESTINATION_UNAVAILABLE");
   case "CONFLICT":throw new ApiError("ENROLLMENT_CONFLICT");
  }
  const receipt=submissionReceipt(parsed.data.receipt);
  if(receipt.checkoutId!==request.checkoutId||receipt.operationId!==request.operationId||receipt.receiptId!==request.receiptId||receipt.method!==request.method||
   receipt.amountSentCentavos!==request.amountSentCentavos||receipt.reference.toUpperCase()!==request.reference.toUpperCase())throw new ApiError("INTERNAL_ERROR");
  return receipt;
 }catch(error){return failure(error);}
}
/**
 * Recover only the verified Student's original renewal payment acknowledgement, independently of later state.
 * @param tx Verified restricted session transaction. @param operationId Original payment operation UUID, not a replacement intent.
 * @returns Original Pending receipt, or null uniformly for missing/foreign/first-payment operations.
 * @throws Safe validation/auth/integrity/database errors. Read-only: no provider, resubmission or idle renewal.
 * @remarks Payment recovery uses a separate route namespace from quote recovery, so equal quote/payment UUIDs are unambiguous.
 */
export async function recoverRenewalPayment(tx:Prisma.TransactionClient,operationId:string):Promise<RenewalPayment|null>{
 await student(tx);const id=uuid.parse(operationId);
 try{
  const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_renewal_payment_operation(${id}::uuid) AS value`;
  if(rows.length!==1)throw new ApiError("INTERNAL_ERROR");if(rows[0]?.value===null)return null;
  const receipt=submissionReceipt(rows[0]?.value);if(receipt.operationId!==id)throw new ApiError("INTERNAL_ERROR");return receipt;
 }catch(error){return failure(error);}
}

/** Read a bounded own current-status renewal payment page; cursor must belong to this account/kind. No mutation or provider I/O; safe auth/validation/conflict errors only. */
export async function listRenewalPayments(tx:Prisma.TransactionClient,input:unknown):Promise<{studentId:string;items:RenewalPayment[];nextCursor:string|null}>{
 const q=z.object({limit:z.coerce.number().int().min(1).max(50).default(20),cursor:uuid.optional()}).strict().parse(input),userId=await student(tx);
 try{
  const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_renewal_payments(${q.cursor??null}::uuid,${q.limit}::integer) AS value`;
  const parsed=z.object({outcome:z.literal("OK"),studentId:uuid,items:z.array(currentPayment).max(q.limit),nextCursor:uuid.nullable()}).strict().safeParse(rows[0]?.value);
  if(rows.length!==1)throw new ApiError("INTERNAL_ERROR");
  if(!parsed.success)throw new ApiError("ENROLLMENT_CONFLICT");const p=parsed.data;
  if(p.studentId!==userId||new Set(p.items.map(r=>r.id)).size!==p.items.length||(p.nextCursor!==null&&p.nextCursor!==p.items.at(-1)?.id))throw new ApiError("INTERNAL_ERROR");
  return {studentId:p.studentId,items:p.items,nextCursor:p.nextCursor};
 }catch(error){return failure(error);}
}

async function admin(tx:Prisma.TransactionClient):Promise<void>{
 const users=await tx.$queryRaw<Array<{role:string}>>`SELECT role FROM public.users WHERE id=public.oak_current_user_id()`;
 if(!users[0])throw new SessionContextError();if(users[0].role!=="ADMIN")throw new ApiError("FORBIDDEN");
}
function decisionOutput(rows:Array<{value:unknown}>){
 const result=z.object({outcome:z.enum(["OK","INVALID","CONFLICT"]),preview:z.unknown().optional(),receipt:z.unknown().optional()}).strict().safeParse(rows[0]?.value);
 if(rows.length!==1||!result.success)throw new ApiError("INTERNAL_ERROR");if(result.data.outcome==="INVALID")throw new ApiError("VALIDATION_ERROR");if(result.data.outcome!=="OK")throw new ApiError("ENROLLMENT_CONFLICT");return result.data;
}
const activation=z.object({id:uuid,operationId:uuid,paymentId:uuid,predecessorPackageId:uuid,package:pack,confirmedAt:instant}).strict();
const decisionReceipt=z.discriminatedUnion("decision",[
 z.object({operationId:uuid,decision:z.literal("CONFIRM"),payment:currentPayment,activation}).strict(),
 z.object({operationId:uuid,decision:z.literal("REJECT"),payment:currentPayment,activation:z.null()}).strict(),
]);
function checkedDecision(value:unknown):RenewalDecisionReceipt{
 const parsed=decisionReceipt.safeParse(value);if(!parsed.success)throw new ApiError("INTERNAL_ERROR");const r=parsed.data;
 if(r.payment.status!==(r.decision==="CONFIRM"?"Confirmed":"Rejected"))throw new ApiError("INTERNAL_ERROR");
 if(r.decision==="CONFIRM"){
  const a=r.activation,p=a.package;if(a.operationId!==r.operationId||a.paymentId!==r.payment.id||a.confirmedAt!==p.startsAt||r.payment.decidedAt!==p.startsAt||p.kind!=="RENEWAL"||p.usedSessions!==0||p.reservedSessions!==0||p.endsAt!==renewalMonthEnd(p.startsAt))throw new ApiError("INTERNAL_ERROR");
 }
 return r;
}
/**
 * Read current locked confirmation eligibility and exact credit count through the private clinical helper.
 * @param tx Verified restricted Admin transaction. @param paymentId Reviewed renewal payment UUID.
 * @returns Curated frozen quote/claim, current pointer/count and canConfirm; no medical text.
 * @throws Safe role/session/conflict/integrity errors. Short source-row locks, no mutations/provider calls.
 * @remarks Backend staged only; HTTP/Admin UI exposure follows redeemed correction compatibility.
 */
export async function getRenewalDecisionPreview(tx:Prisma.TransactionClient,paymentId:string):Promise<RenewalDecisionPreview>{
 await admin(tx);const id=uuid.parse(paymentId);
 try{const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_renewal_decision_preview(${id}::uuid) AS value`;
  const p=z.object({payment:currentPayment,checkout:quote,currentPackageId:uuid,currentPackageVersion:version,availableMedicalCredits:integer.max(2147483637),projectedTotalSessions:integer.min(10),canConfirm:z.boolean()}).strict().safeParse(decisionOutput(rows).preview);
  if(!p.success||p.data.payment.id!==id||p.data.payment.checkoutId!==p.data.checkout.id||p.data.payment.amountSentCentavos!==p.data.checkout.offer.amountDueCentavos||p.data.projectedTotalSessions!==10+p.data.availableMedicalCredits)throw new ApiError("INTERNAL_ERROR");return p.data;
 }catch(error){return failure(error);}
}
/**
 * Atomically decide a renewal with immutable activation, current-pointer replacement, all available credits and outcome/audit.
 * @param tx Verified restricted Admin transaction. @param paymentId Actual claim UUID. @param input Strict confirmed versioned intent; reject requires reason.
 * @returns Original actor/payload-bound terminal acknowledgement, frozen even after later cycles/attendance.
 * @throws Safe validation/auth/conflict/integrity errors; every financial/clinical/outcome write rolls back together.
 * @remarks No network, email, automatic retry or account-approval change. Staged backend; no HTTP write mounted in T018.
 */
export async function decideRenewalPayment(tx:Prisma.TransactionClient,paymentId:string,input:unknown):Promise<RenewalDecisionReceipt>{
 await admin(tx);const id=uuid.parse(paymentId),request=renewalDecisionSchema.parse(input),reason="reason" in request?request.reason:null;
 try{const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_renewal_decide(${id}::uuid,${request.operationId}::uuid,${request.expectedVersion}::integer,${request.decision}::text,${request.confirmed}::boolean,${reason}::text) AS value`;
  const r=checkedDecision(decisionOutput(rows).receipt);if(r.operationId!==request.operationId||r.payment.id!==id||r.decision!==request.decision)throw new ApiError("INTERNAL_ERROR");return r;
 }catch(error){return failure(error);}
}
/** Recover only this verified Admin actor's original renewal decision; null for missing/foreign/first-payment operations. Read-only, no idle renewal or mutation retry. */
export async function recoverRenewalDecision(tx:Prisma.TransactionClient,operationId:string):Promise<RenewalDecisionReceipt|null>{
 await admin(tx);const id=uuid.parse(operationId);
 try{const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_renewal_decision_operation(${id}::uuid) AS value`;
  if(rows.length!==1)throw new ApiError("INTERNAL_ERROR");if(rows[0]?.value===null)return null;const r=checkedDecision(rows[0]?.value);if(r.operationId!==id)throw new ApiError("INTERNAL_ERROR");return r;
 }catch(error){return failure(error);}
}
