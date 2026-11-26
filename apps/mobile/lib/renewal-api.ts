import type { CreateRenewalCheckoutRequest, PaymentDestinationSnapshot, RenewalCheckout, RenewalOffer, RenewalPackage, RenewalPayment, RenewalReceiptStatus, StudentRenewalProgress, SubmitRenewalPaymentRequest } from "@oak/shared";
import { api, ApiClientError } from "./api";
import { readRegistrationImage,type RegistrationImage } from "./registration-image";
const fail=():never=>{throw new ApiClientError("INVALID_RESPONSE");};
const obj=(v:unknown):Record<string,unknown>=>v&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:fail();
const id=(v:unknown):string=>typeof v==="string"&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v)?v.toLowerCase():fail();
const num=(v:unknown,min=0):number=>typeof v==="number"&&Number.isInteger(v)&&v>=min&&v<=2147483647?v:fail();
const text=(v:unknown,max=300):string=>typeof v==="string"&&v.trim()===v&&v.length>0&&v.length<=max?v:fail();
const date=(v:unknown):string=>typeof v==="string"&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v?v:fail();
const bool=(v:unknown):boolean=>typeof v==="boolean"?v:fail();
function choices(v:Record<string,unknown>){
 const frequency=v.frequency===2?2 as const:v.frequency===3?3 as const:fail(),availability=v.availability==="weekday"?"weekday" as const:v.availability==="weekend"?"weekend" as const:fail();
 const module=v.module===null?null:v.module===1?1 as const:v.module===2?2 as const:fail();
 const program=v.program===null?null:v.program==="kyorugi"?"kyorugi" as const:v.program==="poomsae"?"poomsae" as const:v.program==="mixed"?"mixed" as const:fail();
 if((module===null)===(program===null))fail();return {frequency,availability,module,program};
}
function offer(v:unknown):RenewalOffer{const r=obj(v),code=r.code;if(code!=="MODULE_1_GROUP_RENEWAL"&&code!=="MODULE_2_GROUP_RENEWAL"&&code!=="EXPERIENCED_GROUP_RENEWAL"&&code!=="EXPERIENCED_ELITE_RENEWAL")return fail();
 if(r.includesUniform!==false||r.paidSessions!==8||r.bonusSessions!==2||r.currency!=="PHP"||r.enabled!==true)return fail();
 return {id:id(r.id),version:num(r.version,1),code,amountDueCentavos:num(r.amountDueCentavos,1),currency:"PHP",includesUniform:false,paidSessions:8,bonusSessions:2,enabled:true};}
function destination(v:unknown):PaymentDestinationSnapshot{const r=obj(v);if(r.mode!=="synthetic"&&r.mode!=="live")return fail();
 const entry=(v:unknown)=>{const e=obj(v),assetVersion=text(e.assetVersion,64);if(!/^[0-9a-f]{64}$/.test(assetVersion))return fail();return {payeeName:text(e.payeeName,200),assetVersion};};
 return {mode:r.mode,gcash:entry(r.gcash),qrPh:entry(r.qrPh)};}
function quote(v:unknown):RenewalCheckout{const r=obj(v),o=offer(r.offer),c=choices(r);if(r.purpose!=="RENEWAL"||(c.module===null ? !["EXPERIENCED_GROUP_RENEWAL","EXPERIENCED_ELITE_RENEWAL"].includes(o.code) : o.code!==(c.module===1?"MODULE_1_GROUP_RENEWAL":"MODULE_2_GROUP_RENEWAL")))return fail();
 return {id:id(r.id),operationId:id(r.operationId),purpose:"RENEWAL",predecessorPackageId:id(r.predecessorPackageId),currentPackageVersion:num(r.currentPackageVersion,1),progressVersion:num(r.progressVersion,1),offer:o,...c,estimatedMedicalCredits:num(r.estimatedMedicalCredits),destination:destination(r.destination),createdAt:date(r.createdAt)};}
function payment(v:unknown):RenewalPayment{const r=obj(v);if(r.purpose!=="RENEWAL"||(r.status!=="Pending"&&r.status!=="Confirmed"&&r.status!=="Rejected")||(r.method!=="gcash"&&r.method!=="qr_ph"))return fail();
 if(r.version!==(r.status==="Pending"?1:2)||(r.status==="Pending"&&(r.decidedAt!==null||r.reason!==null)))return fail();
 const reference=text(r.reference,100);if(!/^[\x20-\x7e]+$/.test(reference))return fail();
 return {id:id(r.id),checkoutId:id(r.checkoutId),operationId:id(r.operationId),purpose:"RENEWAL",version:num(r.version,1),status:r.status,method:r.method,amountSentCentavos:num(r.amountSentCentavos,1),reference,receiptId:id(r.receiptId),createdAt:date(r.createdAt),decidedAt:r.status==="Pending"?null:date(r.decidedAt),reason:r.reason===null?null:text(r.reason)};}
/**
 * Validate an own renewal preview before rendering purchase controls.
 * @param value Untrusted JSON. @param userId Expected current account UUID.
 * @returns Curated source, eligibility, modules and fee; extras discarded.
 * @throws ApiClientError for foreign/inconsistent data. Pure; no persistence or request.
 */
export function parseRenewalProgress(value:unknown,userId:string):StudentRenewalProgress{
 const r=obj(value);if(id(r.studentId)!==id(userId))return fail();let pack:RenewalPackage|null=null;
 if(r.currentPackage!==null){const p=obj(r.currentPackage),c=choices(p);if((p.kind!=="FIRST"&&p.kind!=="RENEWAL")||p.baseSessions!==10||p.timezone!=="Asia/Manila")return fail();
  pack={id:id(p.id),enrollmentId:id(p.enrollmentId),cycle:num(p.cycle),kind:p.kind,...c,baseSessions:10,redeemedMedicalSessions:num(p.redeemedMedicalSessions),totalSessions:num(p.totalSessions,10),usedSessions:num(p.usedSessions),remainingSessions:num(p.remainingSessions),reservedSessions:num(p.reservedSessions),startsAt:date(p.startsAt),endsAt:date(p.endsAt),timezone:"Asia/Manila"};
  if(pack.totalSessions!==10+pack.redeemedMedicalSessions||pack.usedSessions+pack.remainingSessions!==pack.totalSessions||pack.reservedSessions>pack.remainingSessions||pack.endsAt<=pack.startsAt||pack.kind==="FIRST"&&(pack.cycle!==0||pack.redeemedMedicalSessions!==0))return fail();
 }
 if(!Array.isArray(r.modules)||r.modules.length>2||!Array.isArray(r.offers)||r.offers.length>2)return fail();
 const modules=r.modules.map((v):StudentRenewalProgress["modules"][number]=>{const m=obj(v);if((m.module!==1&&m.module!==2)||(m.state!=="InProgress"&&m.state!=="Completed"))return fail();return {module:m.module,version:num(m.version,1),state:m.state,completedAt:m.state==="Completed"?date(m.completedAt):m.completedAt===null?null:fail()};});
 const e=obj(r.eligibility),reason=e.reason;if(reason!=="Expired"&&reason!=="Exhausted"&&reason!=="ExpiredAndExhausted"&&reason!=="TooEarly"&&reason!=="NoPackage")return fail();
 const currentPackageVersion=r.currentPackageVersion===null?null:num(r.currentPackageVersion,1),retrievedAt=date(r.retrievedAt);
 const expired=pack!==null&&retrievedAt>=pack.endsAt,exhausted=pack!==null&&pack.usedSessions===pack.totalSessions;
 if(bool(e.eligible)!==(expired||exhausted)||reason!==(pack===null?"NoPackage":expired&&exhausted?"ExpiredAndExhausted":expired?"Expired":exhausted?"Exhausted":"TooEarly")||currentPackageVersion!==(pack===null?null:pack.cycle+1))return fail();
 if(pack?.module!==null&&pack!==null&&(modules.length!==2||modules[0]?.module!==1||modules[1]?.module!==2)||pack?.module===null&&modules.length!==0)return fail();
 if(modules[1]?.state==="Completed"&&modules[0]?.state!=="Completed")return fail();
 const regularTransitionAvailable=r.regularTransitionAvailable===undefined ? false : bool(r.regularTransitionAvailable);
 if(regularTransitionAvailable&&(pack===null||pack.module===null||modules.length!==2||modules.some(item=>item.state!=="Completed")))return fail();
 const repeatModule1Available=r.repeatModule1Available===undefined ? false : bool(r.repeatModule1Available);
 if(repeatModule1Available&&(regularTransitionAvailable||pack===null||pack.module===null||modules[0]?.state!=="Completed"))return fail();
 const offers=r.offers.map(offer),expectedCode=regularTransitionAvailable||pack?.module===null?"EXPERIENCED_GROUP_RENEWAL":repeatModule1Available?"MODULE_1_GROUP_RENEWAL":modules[0]?.state==="Completed"?"MODULE_2_GROUP_RENEWAL":"MODULE_1_GROUP_RENEWAL";
 if(pack===null&&(offers.length>0||modules.length>0)||pack!==null&&offers.some(o=>o.code!==expectedCode&&!((regularTransitionAvailable||pack?.module===null)&&o.code==="EXPERIENCED_ELITE_RENEWAL"))||new Set(offers.map(o=>o.code)).size!==offers.length||new Set(offers.map(o=>o.id)).size!==offers.length)return fail();
 return {studentId:id(r.studentId),retrievedAt,currentPackage:pack,currentPackageVersion,progressVersion:num(r.progressVersion,1),modules,eligibility:{eligible:bool(e.eligible),reason},hasPendingPayment:bool(r.hasPendingPayment),...(regularTransitionAvailable ? {regularTransitionAvailable:true} : {}),...(repeatModule1Available ? {repeatModule1Available:true} : {}),availableMedicalCredits:num(r.availableMedicalCredits),offers};
}
/**
 * Validate original receipt status against its checkout, without returning provider keys/URLs.
 * @param value Untrusted JSON. @param checkoutId Original own quote.
 * @returns Physical state/current usability and bounded cleanup delay.
 * @throws ApiClientError on identity/state mismatch. Pure; no I/O/persistence.
 */
export function parseRenewalReceipt(value:unknown,checkoutId:string):RenewalReceiptStatus{
 const r=obj(value);if(id(r.checkoutId)!==id(checkoutId)||(r.state!=="Uploading"&&r.state!=="Ready"&&r.state!=="Failed"&&r.state!=="CleanupPending")||(r.mimeType!=="image/png"&&r.mimeType!=="image/jpeg"))return fail();
 const usable=bool(r.usable),retryAfterSeconds=num(r.retryAfterSeconds);if(usable&&r.state!=="Ready"||retryAfterSeconds>120)return fail();
 return {id:id(r.id),checkoutId:id(r.checkoutId),state:r.state,mimeType:r.mimeType,createdAt:date(r.createdAt),usable,retryAfterSeconds};
}
/**
 * Compose strict renewal reads/mutations and original recovery on the single-attempt bearer client.
 * @param request Trusted transport injection; defaults to the shared client.
 * @returns Validated account/intent-bound methods, including exact receipt status/removal.
 * @throws Safe ApiClientError/RegistrationImageError. Upload reads only selected local images;
 * no automatic mutation retry, persisted draft or arbitrary URL/owner selection.
 */
export function createRenewalApi(request:typeof api.request=api.request){
 const bound=(v:unknown,userId:string)=>{const r=obj(v);if(id(r.studentId)!==id(userId))return fail();return r;};
 return {
  read:async(userId:string,interactive=false)=>parseRenewalProgress(await request(`/student/renewals/eligibility${interactive?"?activity=interactive":""}`,"GET"),userId),
  history:async(userId:string,cursor:string|null=null)=>{const r=bound(await request(`/student/renewals/payments?limit=20${cursor?`&cursor=${id(cursor)}`:""}`,"GET"),userId);if(!Array.isArray(r.items)||r.items.length>20)return fail();const items=r.items.map(payment),nextCursor=r.nextCursor===null?null:id(r.nextCursor);if(new Set(items.map(p=>p.id)).size!==items.length||nextCursor!==null&&nextCursor!==items.at(-1)?.id)return fail();return {items,nextCursor};},
  checkout:async(userId:string,input:CreateRenewalCheckoutRequest)=>{const q=quote(bound(await request("/student/renewals/checkout","POST",input),userId).checkout);if(q.operationId!==input.operationId||q.offer.id!==input.offerId||q.offer.version!==input.offerVersion||q.currentPackageVersion!==input.expectedCurrentPackageVersion||q.progressVersion!==input.expectedProgressVersion||q.frequency!==input.frequency||q.availability!==input.availability||q.program!==(input.program??null))return fail();return q;},
  submit:async(userId:string,input:SubmitRenewalPaymentRequest)=>{const p=payment(bound(await request(`/student/renewals/${id(input.checkoutId)}/payment`,"POST",input),userId).payment);if(p.operationId!==input.operationId||p.checkoutId!==input.checkoutId||p.receiptId!==input.receiptId||p.amountSentCentavos!==input.amountSentCentavos||p.method!==input.method||p.reference.toUpperCase()!==input.reference.trim().toUpperCase()||p.status!=="Pending")return fail();return p;},
  recoverQuote:async(operation:string)=>{const r=obj(await request(`/student/renewals/operations/${id(operation)}`,"GET"));if(r.found===false)return null;const result=obj(r.result);if(r.found!==true||result.kind!=="Checkout")return fail();const q=quote(result.receipt);if(q.operationId!==operation)return fail();return q;},
  recoverPayment:async(operation:string)=>{const r=obj(await request(`/student/renewals/payment-operations/${id(operation)}`,"GET"));if(r.found===false)return null;const result=obj(r.result);if(r.found!==true||result.kind!=="Payment")return fail();const p=payment(result.receipt);if(p.operationId!==operation||p.status!=="Pending")return fail();return p;},
  upload:async(checkoutId:string,operationId:string,image:RegistrationImage)=>{const r=obj(await request(`/student/renewals/${id(checkoutId)}/receipt`,"POST",undefined,true,{checkoutId,operationId,renewal:true,blob:await readRegistrationImage(image),mimeType:image.mimeType,extension:image.extension}));if(r.state!=="Ready")return fail();return id(r.receiptId);},
  receiptStatus:async(checkoutId:string,operationId:string)=>parseRenewalReceipt(await request(`/student/renewals/${id(checkoutId)}/receipt/operations/${id(operationId)}`,"GET"),checkoutId),
  removeReceipt:async(checkoutId:string,operationId:string)=>parseRenewalReceipt(await request(`/student/renewals/${id(checkoutId)}/receipt/operations/${id(operationId)}/remove`,"POST",{}),checkoutId),
 };
}
/** Account-bound native renewal gateway; configuration/token are resolved only at dispatch. */
export const renewalApi=createRenewalApi();
