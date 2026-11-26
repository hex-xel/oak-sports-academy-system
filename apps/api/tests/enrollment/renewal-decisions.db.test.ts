import { randomUUID } from "node:crypto";
import { afterAll,beforeAll,beforeEach,describe,expect,it } from "vitest";
import type { RenewalDecisionReceipt } from "@oak/shared";
import { createSecurityDatabase } from "../helpers/db.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";
import { medicalRedemptionFixture } from "./medical-redemption-foundation.helpers.js";
import { readyReceiptFixture } from "./helpers.js";
import { schedulingFixture } from "../scheduling/helpers.js";
import { attendanceInput, ownAttendanceResult, secondAttendanceClass } from "../attendance/helpers.js";
import { markAttendance } from "../../src/modules/attendance/attendance.service.js";
import { verifyAuditChain } from "../../src/modules/audit/audit.service.js";
import { createRenewalCheckout,decideRenewalPayment,getRenewalDecisionPreview,getRenewalEligibility,recoverRenewalDecision,recoverRenewalPayment,submitRenewalPayment } from "../../src/modules/enrollment/renewal.service.js";
import { changeModuleProgress } from "../../src/modules/enrollment/module-progress.service.js";
const fixture=createSecurityDatabase({concurrency:true}),helpers=renewalFoundationFixture(fixture),medical=medicalRedemptionFixture(fixture);
const destination={mode:"synthetic" as const,gcash:{payeeName:"Synthetic decision fixture",assetVersion:"a".repeat(64)},qrPh:{payeeName:"Synthetic decision fixture",assetVersion:"b".repeat(64)}};
const confirmation=()=>({operationId:randomUUID(),expectedVersion:1,confirmed:true as const,decision:"CONFIRM" as const});
async function pending(existing=false){
 if(!existing)await helpers.source(false,new Date(Date.now()-60*86400000));
 for(const suffix of ["1","2","3"])fixture.ownEnrollmentOffer(`00700000-0000-4000-8000-00000000000${suffix}`);
 const q=await fixture.asUser(fixture.alice.id,async tx=>{const s=await getRenewalEligibility(tx);return createRenewalCheckout(tx,{operationId:randomUUID(),offerId:s.offers[0]!.id,offerVersion:s.offers[0]!.version,expectedCurrentPackageVersion:s.currentPackageVersion!,expectedProgressVersion:s.progressVersion,frequency:2,availability:"weekday"},destination);});
 fixture.ownRenewalRecord("enrollment_checkouts",q.id);fixture.ownRenewalRecord("renewal_checkout_context",q.id);
 const input={operationId:randomUUID(),checkoutId:q.id,method:"qr_ph" as const,amountSentCentavos:399900,reference:`DECISION-${randomUUID()}`,receiptId:await readyReceiptFixture(fixture,q.id)};
 const pay=await fixture.asUser(fixture.alice.id,tx=>submitRenewalPayment(tx,input,destination));fixture.ownRenewalRecord("enrollment_payments",pay.id);return {q,pay,input};
}
function ownResult(r:RenewalDecisionReceipt){if(r.decision==="CONFIRM"){fixture.ownRenewalRecord("renewal_activations",r.activation.id);fixture.ownRenewalRecord("package_entitlements",r.activation.package.id);fixture.ownRenewalRecord("enrollment_current_package",r.activation.package.enrollmentId);}}
async function decide(paymentId:string,input:unknown){const r=await fixture.asUser(fixture.actor.id,tx=>decideRenewalPayment(tx,paymentId,input));ownResult(r);
 if(r.decision==="CONFIRM"){const rows=await fixture.admin.medicalCreditRedemption.findMany({where:{activationId:r.activation.id}});for(const row of rows){fixture.ownRenewalRecord("medical_credit_redemptions",row.id);fixture.ownAttendanceRecord("medical_credit_revisions",row.revisionId);}}return r;}
const preview=(id:string)=>fixture.asUser(fixture.actor.id,tx=>getRenewalDecisionPreview(tx,id));

describe("staged renewal decision backend on restricted sessions",()=>{
 beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
 it("requires Admin authority/explicit strict intent and keeps medical helpers private",async()=>{
  const s=await pending();await expect(fixture.asUser(fixture.alice.id,tx=>getRenewalDecisionPreview(tx,s.pay.id))).rejects.toMatchObject({code:"FORBIDDEN"});
  await expect(fixture.asUser(fixture.alice.id,tx=>tx.$queryRaw`SELECT public.oak_renewal_decide(${s.pay.id}::uuid,${randomUUID()}::uuid,1,'CONFIRM',true,NULL)`)).rejects.toMatchObject({code:"P2010",meta:{code:"42501"}});
  for(const fn of ["count","redeem"]){await expect(fixture.asUser(fixture.actor.id,tx=>fn==="count"?tx.$queryRaw`SELECT public.oak_renewal_credit_count(${fixture.alice.id}::uuid)`:tx.$queryRaw`SELECT public.oak_renewal_redeem(${randomUUID()}::uuid)`)).rejects.toThrow();}
  await expect(decide(s.pay.id,{...confirmation(),redeemedSessions:100})).rejects.toThrow();await expect(decide(s.pay.id,{...confirmation(),decision:"REJECT"})).rejects.toThrow();
  expect(await fixture.admin.renewalActivation.count()).toBe(0);
 });
 it("confirms base10 for one calendar month, switches only current pointer and atomically emits outcome/audit",async()=>{
  const s=await pending(),old=await fixture.admin.packageEntitlement.findUniqueOrThrow({where:{id:s.q.predecessorPackageId}}),request=confirmation();
  expect(await preview(s.pay.id)).toMatchObject({canConfirm:true,availableMedicalCredits:0,projectedTotalSessions:10});
  const r=await decide(s.pay.id,request);expect(r.decision).toBe("CONFIRM");if(r.decision!=="CONFIRM")throw new Error("Expected confirmation");
  expect(r.payment).toMatchObject({status:"Confirmed",version:2});expect(r.activation.package).toMatchObject({kind:"RENEWAL",cycle:1,totalSessions:10,usedSessions:0,remainingSessions:10,redeemedMedicalSessions:0});
  const month=await fixture.admin.$queryRaw<Array<{value:Date}>>`SELECT public.oak_package_month_end(${r.activation.confirmedAt}::timestamptz) AS value`;
  expect(r.activation.package.endsAt).toBe(month[0]!.value.toISOString());expect(await fixture.admin.packageEntitlement.findUnique({where:{id:old.id}})).toEqual(old);
  expect(await fixture.admin.enrollmentCurrentPackage.findUnique({where:{enrollmentId:old.enrollmentId}})).toMatchObject({entitlementId:r.activation.package.id,cycleNumber:1,version:2});
  expect(await fixture.admin.paymentOutcome.count({where:{paymentId:s.pay.id,status:"CONFIRMED"}})).toBe(1);expect(await fixture.admin.auditLog.count({where:{action:"RENEWAL_PAYMENT_DECIDED"}})).toBe(1);
  expect(verifyAuditChain(await fixture.admin.auditLog.findMany()).valid).toBe(true);expect(await decide(s.pay.id,request)).toEqual(r);
  expect((await fixture.asUser(fixture.alice.id,tx=>recoverRenewalPayment(tx,s.input.operationId)))?.status).toBe("Pending");
 });
 it("redeems all approved available credits once, records destination versions and leaves source grant unchanged",async()=>{
  const seed=await schedulingFixture(fixture,{confirmationAt:new Date(Date.now()-60*86400000),sessionAt:new Date(Date.now()-45*86400000)});
  const first=await fixture.admin.$transaction(tx=>medical.availableCredit(tx,seed)),next=await secondAttendanceClass(fixture,seed);
  await fixture.admin.$transaction(tx=>medical.availableCredit(tx,{...seed,session:next.session,alice:next.assignment}));
  const s=await pending(true),old=await fixture.admin.packageEntitlement.findUniqueOrThrow({where:{id:seed.aliceGrant.id}}),request=confirmation();
  expect(await preview(s.pay.id)).toMatchObject({availableMedicalCredits:2,projectedTotalSessions:12});
  const r=await decide(s.pay.id,request);if(r.decision!=="CONFIRM")throw new Error("Expected confirmation");expect(r.activation.package).toMatchObject({totalSessions:12,redeemedMedicalSessions:2,baseSessions:10});
  expect(await fixture.admin.medicalCreditRedemption.count()).toBe(2);expect(await fixture.admin.medicalCarryCredit.findUnique({where:{id:first.id}})).toMatchObject({state:"REDEEMED",version:2});
  expect(await fixture.admin.packageEntitlement.findUnique({where:{id:old.id}})).toEqual(old);expect(await decide(s.pay.id,request)).toEqual(r);expect(await fixture.admin.medicalCreditRedemption.count()).toBe(2);
 });
 it("rejects without grant/spending, reserves the reference and recovers the original reasoned decision",async()=>{
  const s=await pending(),request={...confirmation(),decision:"REJECT",reason:"Synthetic reconciliation failure."};const r=await decide(s.pay.id,request);
  expect(r).toMatchObject({decision:"REJECT",activation:null,payment:{status:"Rejected",reason:request.reason}});expect(await fixture.admin.renewalActivation.count()).toBe(0);expect(await fixture.admin.medicalCreditRedemption.count()).toBe(0);
  expect(await fixture.asUser(fixture.actor.id,tx=>recoverRenewalDecision(tx,request.operationId))).toEqual(r);
  expect((await fixture.admin.enrollmentPayment.findUniqueOrThrow({where:{id:s.pay.id}})).canonicalReference).toBe(s.input.reference.toUpperCase());
  await expect(decide(s.pay.id,{...request,reason:"Changed reason"})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});expect(await fixture.admin.paymentOutcome.count({where:{paymentId:s.pay.id,status:"REJECTED"}})).toBe(1);
 });
 it("rolls activation/pointer/redemptions/outcome/audit back together with its caller",async()=>{
  const seed=await schedulingFixture(fixture,{confirmationAt:new Date(Date.now()-60*86400000),sessionAt:new Date(Date.now()-45*86400000)}),credit=await fixture.admin.$transaction(tx=>medical.availableCredit(tx,seed));const s=await pending(true),marker=new Error("Synthetic decision rollback");
  await expect(fixture.asUser(fixture.actor.id,async tx=>{ownResult(await decideRenewalPayment(tx,s.pay.id,confirmation()));throw marker;})).rejects.toBe(marker);
  expect(await fixture.admin.renewalActivation.count()).toBe(0);expect(await fixture.admin.medicalCreditRedemption.count()).toBe(0);expect(await fixture.admin.paymentOutcome.count()).toBe(0);expect(await fixture.admin.auditLog.count({where:{action:"RENEWAL_PAYMENT_DECIDED"}})).toBe(0);
  expect(await fixture.admin.medicalCarryCredit.findUnique({where:{id:credit.id}})).toMatchObject({state:"AVAILABLE",version:1});expect(await fixture.admin.enrollmentPayment.findUnique({where:{id:s.pay.id}})).toMatchObject({status:"PENDING",version:1});
  expect(await fixture.admin.enrollmentCurrentPackage.findUnique({where:{enrollmentId:seed.aliceGrant.enrollmentId}})).toMatchObject({entitlementId:seed.aliceGrant.id,version:1});
 });
 it.each(["payment_outcomes","audit_logs"] as const)("rolls back renewal confirmation when %s rejects the write",async(table)=>{
  const s=await pending(),input=confirmation();
  // The guarded disposable database has its own connection; production functions stay intact.
  const createTrigger=table==="payment_outcomes"
   ? 'CREATE TRIGGER t023_reject_write BEFORE INSERT ON public.payment_outcomes FOR EACH STATEMENT EXECUTE FUNCTION public.t023_reject_write()'
   : 'CREATE TRIGGER t023_reject_write BEFORE INSERT ON public.audit_logs FOR EACH STATEMENT EXECUTE FUNCTION public.t023_reject_write()';
  const dropTrigger=table==="payment_outcomes"
   ? 'DROP TRIGGER IF EXISTS t023_reject_write ON public.payment_outcomes'
   : 'DROP TRIGGER IF EXISTS t023_reject_write ON public.audit_logs';
  await fixture.admin.$transaction(async tx=>{
   await tx.$executeRaw`CREATE FUNCTION public.t023_reject_write() RETURNS trigger LANGUAGE plpgsql
    SET search_path=pg_catalog AS $$ BEGIN RAISE EXCEPTION 'Synthetic T023 write failure'; END; $$`;
   await tx.$executeRawUnsafe(createTrigger);
  });
  try {
   await expect(decide(s.pay.id,input)).rejects.toThrow("Synthetic T023 write failure");
  } finally {
   await fixture.admin.$transaction(async tx=>{
    await tx.$executeRawUnsafe(dropTrigger);
    await tx.$executeRaw`DROP FUNCTION public.t023_reject_write()`;
   });
  }
  expect(await fixture.admin.enrollmentPayment.findUnique({where:{id:s.pay.id}})).toMatchObject({status:"PENDING",version:1});
  expect(await fixture.admin.enrollmentCurrentPackage.findUnique({where:{userId:fixture.alice.id}})).toMatchObject({entitlementId:s.q.predecessorPackageId,version:1});
  expect(await fixture.admin.renewalActivation.count()).toBe(0);
  expect(await fixture.admin.paymentOutcome.count()).toBe(0);
  expect(await fixture.admin.auditLog.count({where:{action:"RENEWAL_PAYMENT_DECIDED"}})).toBe(0);
  expect((await decide(s.pay.id,input)).decision).toBe("CONFIRM");
 });
 it("serializes identical and conflicting concurrent decisions without a second successor/outcome",async()=>{
  const s=await pending(),request=confirmation(),[a,b]=await Promise.all([decide(s.pay.id,request),decide(s.pay.id,request)]);expect(a).toEqual(b);
  await expect(decide(s.pay.id,{...confirmation(),decision:"REJECT",reason:"Synthetic conflicting action."})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
  expect(await fixture.admin.renewalActivation.count()).toBe(1);expect(await fixture.admin.paymentOutcome.count({where:{paymentId:s.pay.id}})).toBe(1);
 });
 it("keeps the successor current when a corrected mark reverses early exhaustion",async()=>{
  const day=86_400_000;
  const seed=await schedulingFixture(fixture,{confirmationAt:new Date(Date.now()-2*day),sessionAt:new Date(Date.now()-day)});
  const mark=async(sessionId:string,change:Parameters<typeof attendanceInput>[1][number])=>
   ownAttendanceResult(fixture,await fixture.asUser(fixture.actor.id,tx=>markAttendance(tx,sessionId,attendanceInput(fixture,[change]))));
  let last={session:seed.session,assignment:seed.alice};
  for(let index=0;index<10;index++){
   if(index>0)last=await secondAttendanceClass(fixture,{...seed,session:last.session});
   await mark(last.session.id,{assignmentId:last.assignment.id,expectedAttendanceVersion:0,mark:"Present"});
  }
  expect((await fixture.asUser(fixture.alice.id,tx=>getRenewalEligibility(tx))).eligibility).toEqual({eligible:true,reason:"Exhausted"});
  const claim=await pending(true),input=confirmation(),original=await decide(claim.pay.id,input);
  if(original.decision!=="CONFIRM")throw new Error("Expected confirmed renewal.");
  const successorId=original.activation.package.id;

  await mark(last.session.id,{assignmentId:last.assignment.id,expectedAttendanceVersion:1,mark:"Unmarked",
   correctionReason:"Synthetic correction to the final predecessor mark."});

  const predecessor=await fixture.admin.packageEntitlement.findUniqueOrThrow({where:{id:seed.aliceGrant.id}});
  expect(predecessor.endsAt.getTime()).toBeGreaterThan(Date.now());
  expect(predecessor.usedSessions).toBe(9);
  expect((await fixture.admin.packageEntitlement.findUniqueOrThrow({where:{id:successorId}})).usedSessions).toBe(0);
  expect(await fixture.admin.enrollmentCurrentPackage.findUnique({where:{userId:fixture.alice.id}})).toMatchObject({entitlementId:successorId,cycleNumber:1,version:2});
  expect(await decide(claim.pay.id,input)).toEqual(original);
  expect(await fixture.admin.renewalActivation.count()).toBe(1);
 });
 it("replays the first renewal receipt after a second confirmed cycle",async()=>{
  const first=await pending(),input=confirmation(),original=await decide(first.pay.id,input);
  if(original.decision!=="CONFIRM")throw new Error("Expected confirmed renewal.");
  // Seed the next confirmed cycle to exercise historical replay without advancing
  // the database clock or changing the first renewal's immutable package.
  const source=await helpers.sourceForGrant(original.activation.package.id);
  const second=await fixture.admin.$transaction(async tx=>{
   const quote=await helpers.quote(tx,source,{predecessorCycle:1});
   const payment=await helpers.claim(tx,quote);
   return helpers.activate(tx,source,quote,payment);
  });
  expect(await decide(first.pay.id,input)).toEqual(original);
  expect(await fixture.asUser(fixture.actor.id,tx=>recoverRenewalDecision(tx,input.operationId))).toEqual(original);
  expect(await fixture.admin.enrollmentCurrentPackage.findUnique({where:{userId:fixture.alice.id}})).toMatchObject({entitlementId:second.next,cycleNumber:2,version:3});
  expect(await fixture.admin.renewalActivation.count()).toBe(2);
  expect(await fixture.admin.paymentOutcome.count({where:{paymentId:first.pay.id}})).toBe(1);
  expect(await fixture.admin.auditLog.count({where:{action:"RENEWAL_PAYMENT_DECIDED"}})).toBe(1);
 });
 it("honors an already submitted Module1 quote after assessed completion, and rejects inactive Student confirmation",async()=>{
  const s=await pending();const m=await fixture.asUser(fixture.actor.id,tx=>changeModuleProgress(tx,fixture.alice.id,"1",{operationId:randomUUID(),expectedVersion:1,confirmed:true,assessmentNote:"Synthetic subsequent assessment."},"COMPLETE"));
  fixture.ownRenewalRecord("module_progress",m.progressId);fixture.ownRenewalRecord("module_progress_operations",m.operationId);fixture.ownRenewalRecord("module_progress_revisions",m.revisionId);
  await fixture.admin.user.update({where:{id:fixture.alice.id},data:{status:"SUSPENDED"}});expect((await preview(s.pay.id)).canConfirm).toBe(false);await expect(decide(s.pay.id,confirmation())).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
  await fixture.admin.user.update({where:{id:fixture.alice.id},data:{status:"ACTIVE"}});const r=await decide(s.pay.id,confirmation());if(r.decision!=="CONFIRM")throw new Error("Expected confirmation");expect(r.activation.package.module).toBe(1);
 });
 it("keeps decision recovery bound to the original Admin actor",async()=>{
  const s=await pending(),request=confirmation();await decide(s.pay.id,request);
  // asUser accepts only reset-created principals with registered real sessions.
  // Promote the unused owned Bob principal rather than adding an unregistered login.
  const other=fixture.bob.id;await fixture.admin.user.update({where:{id:other},data:{role:"ADMIN"}});
  try{
   expect(await fixture.asUser(other,tx=>recoverRenewalDecision(tx,request.operationId))).toBeNull();expect(await fixture.asUser(fixture.actor.id,tx=>recoverRenewalDecision(tx,randomUUID()))).toBeNull();
   await expect(fixture.asUser(other,tx=>decideRenewalPayment(tx,s.pay.id,request))).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
  }finally{await fixture.admin.user.update({where:{id:other},data:{role:"STUDENT"}});}
 });
});
