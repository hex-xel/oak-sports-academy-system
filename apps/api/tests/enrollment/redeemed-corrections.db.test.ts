import { randomUUID } from "node:crypto";
import { afterAll,beforeAll,beforeEach,describe,expect,it,vi } from "vitest";
import type { AbsenceDecisionReceipt, AttendanceMark, DecideAbsenceRequest } from "@oak/shared";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "../scheduling/helpers.js";
import { attendanceInput,ownAttendanceResult } from "../attendance/helpers.js";
import { readyReceiptFixture } from "./helpers.js";
import { markAttendance,getAdminAttendanceSession } from "../../src/modules/attendance/attendance.service.js";
import { submitAbsenceExplanation } from "../../src/modules/attendance/absence-explanation.service.js";
import { decideAbsenceReview,getAbsenceReview,getAbsenceDecisionOperation } from "../../src/modules/attendance/absence-review.service.js";
import { getOwnAbsenceRequest } from "../../src/modules/attendance/student-attendance.service.js";
import { createRenewalCheckout,decideRenewalPayment,getRenewalEligibility,submitRenewalPayment } from "../../src/modules/enrollment/renewal.service.js";
import * as audit from "../../src/modules/audit/audit.service.js";

const fixture=createSecurityDatabase({concurrency:true});
const destination={mode:"synthetic" as const,gcash:{payeeName:"Synthetic correction fixture",assetVersion:"a".repeat(64)},qrPh:{payeeName:"Synthetic correction fixture",assetVersion:"b".repeat(64)}};
const operation=()=>{const id=randomUUID();fixture.ownAttendanceRecord("absence_operations",id);return id;};
function track(r:AbsenceDecisionReceipt){fixture.ownAttendanceRecord("absence_decisions",r.decisionId);if(r.creditId)fixture.ownAttendanceRecord("medical_carry_credits",r.creditId);if(r.creditRevisionId)fixture.ownAttendanceRecord("medical_credit_revisions",r.creditRevisionId);return r;}
const reviewInput=(version=1):DecideAbsenceRequest=>({operationId:operation(),expectedRequestVersion:1,expectedAttendanceVersion:version,decision:"ApproveMedical",reason:"Synthetic assessed medical approval.",confirmed:true});
async function source(){
 const seed=await schedulingFixture(fixture,{confirmationAt:new Date(Date.now()-60*86400000),sessionAt:new Date(Date.now()-45*86400000)});
 const r=ownAttendanceResult(fixture,await fixture.asUser(fixture.actor.id,tx=>markAttendance(tx,seed.session.id,attendanceInput(fixture,[{assignmentId:seed.alice.id,expectedAttendanceVersion:0,mark:"Absent"}]))));
 const attendanceId=r.changes[0]!.attendanceId;
 const request=await submit(attendanceId,1);return {seed,attendanceId,requestId:request.requestId};
}
async function submit(attendanceId:string,version:number){const r=await fixture.asUser(fixture.alice.id,tx=>submitAbsenceExplanation(tx,attendanceId,{operationId:operation(),expectedAttendanceVersion:version,explanation:"Synthetic medical explanation."}));fixture.ownAttendanceRecord("absence_requests",r.requestId);return r;}
const approve=(requestId:string,input=reviewInput())=>fixture.asUser(fixture.actor.id,async tx=>track(await decideAbsenceReview(tx,requestId,input)));
type Source=Awaited<ReturnType<typeof source>>;
function correction(s:Source,version:number,mark:AttendanceMark){return attendanceInput(fixture,[{assignmentId:s.seed.alice.id,expectedAttendanceVersion:version,mark,correctionReason:"Synthetic correction after source review."}]);}
const correct=(s:Source,version:number,mark:AttendanceMark)=>fixture.asUser(fixture.actor.id,async tx=>ownAttendanceResult(fixture,await markAttendance(tx,s.seed.session.id,correction(s,version,mark))));
async function pending(){
 for(const suffix of ["1","2","3"])fixture.ownEnrollmentOffer(`00700000-0000-4000-8000-00000000000${suffix}`);
 const q=await fixture.asUser(fixture.alice.id,async tx=>{const e=await getRenewalEligibility(tx);return createRenewalCheckout(tx,{operationId:randomUUID(),offerId:e.offers[0]!.id,offerVersion:e.offers[0]!.version,expectedCurrentPackageVersion:e.currentPackageVersion!,expectedProgressVersion:e.progressVersion,frequency:2,availability:"weekday"},destination);});
 fixture.ownRenewalRecord("enrollment_checkouts",q.id);fixture.ownRenewalRecord("renewal_checkout_context",q.id);
 const image=await readyReceiptFixture(fixture,q.id),p=await fixture.asUser(fixture.alice.id,tx=>submitRenewalPayment(tx,{operationId:randomUUID(),checkoutId:q.id,method:"qr_ph",amountSentCentavos:q.offer.amountDueCentavos,reference:`CORRECTION-${randomUUID()}`,receiptId:image},destination));fixture.ownRenewalRecord("enrollment_payments",p.id);return p;
}
async function confirm(paymentId:string){
 const r=await fixture.asUser(fixture.actor.id,tx=>decideRenewalPayment(tx,paymentId,{operationId:randomUUID(),expectedVersion:1,decision:"CONFIRM",confirmed:true}));if(r.decision!=="CONFIRM")throw new Error("Synthetic confirmation required.");
 fixture.ownRenewalRecord("renewal_activations",r.activation.id);fixture.ownRenewalRecord("package_entitlements",r.activation.package.id);
 // Register the pointer from this authoritative result; renewed pointers are never adopted by cleanup.
 fixture.ownRenewalRecord("enrollment_current_package",r.activation.package.enrollmentId);
 const rows=await fixture.admin.medicalCreditRedemption.findMany({where:{activationId:r.activation.id}});for(const row of rows){fixture.ownRenewalRecord("medical_credit_redemptions",row.id);fixture.ownAttendanceRecord("medical_credit_revisions",row.revisionId);}return r;
}
describe("redeemed medical benefit survives audited source correction",()=>{
 beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
 it.each(["Present","Unmarked"] as const)("preserves redeemed destination through %s and reports the correct own/Admin state",async mark=>{
  const s=await source(),input=reviewInput(),original=await approve(s.requestId,input),p=await pending(),r=await confirm(p.id);
  const before=await fixture.admin.packageEntitlement.findUniqueOrThrow({where:{id:r.activation.package.id}}),redemption=await fixture.admin.medicalCreditRedemption.findMany(),credit=await fixture.admin.medicalCarryCredit.findUniqueOrThrow({where:{id:original.creditId!}});
  const changed=await correct(s,1,mark);expect(changed.changes[0]).toMatchObject({medicalCreditState:"Redeemed",medicalCreditRevisionId:null,debitDelta:mark==="Unmarked"?-1:0});
  expect(await fixture.admin.packageEntitlement.findUnique({where:{id:before.id}})).toEqual(before);expect(await fixture.admin.medicalCreditRedemption.findMany()).toEqual(redemption);expect(await fixture.admin.medicalCarryCredit.findUnique({where:{id:credit.id}})).toEqual(credit);
  expect((await fixture.asUser(fixture.actor.id,tx=>getAdminAttendanceSession(tx,s.seed.session.id))).roster.find(row=>row.studentId===fixture.alice.id)?.medicalCreditState).toBe("Redeemed");
  expect(await fixture.asUser(fixture.actor.id,tx=>getAbsenceReview(tx,s.requestId,{}))).toMatchObject({medicalCreditState:"Redeemed",summary:{superseded:true}});
  expect(await fixture.asUser(fixture.alice.id,tx=>getOwnAbsenceRequest(tx,s.requestId,{}))).toMatchObject({medicalCreditState:"Redeemed",mark});
  expect(await fixture.asUser(fixture.actor.id,tx=>getAbsenceDecisionOperation(tx,input.operationId))).toEqual(original);
  expect(await fixture.admin.attendanceRevision.count({where:{attendanceId:s.attendanceId}})).toBe(2);
 });
 it("records AlreadyRedeemed on a new absence episode, with no new credit revision or destination",async()=>{
  const s=await source(),first=await approve(s.requestId),p=await pending();await confirm(p.id);await correct(s,1,"Present");await correct(s,2,"Absent");
  const next=await submit(s.attendanceId,3),input=reviewInput(3),r=await approve(next.requestId,input);
  expect(r).toMatchObject({state:"Approved",medicalCreditState:"AlreadyRedeemed",creditId:first.creditId,creditRevisionId:null,creditVersion:2});
  expect(await approve(next.requestId,input)).toEqual(r);expect(await fixture.asUser(fixture.actor.id,tx=>getAbsenceDecisionOperation(tx,input.operationId))).toEqual(r);
  expect(await fixture.admin.medicalCarryCredit.count()).toBe(1);expect(await fixture.admin.medicalCreditRevision.count()).toBe(2);expect(await fixture.admin.medicalCreditRedemption.count()).toBe(1);
  expect(await fixture.admin.auditLog.count({where:{action:"ABSENCE_REVIEW_DECIDED"}})).toBe(2);
  expect((await fixture.asUser(fixture.alice.id,tx=>getRenewalEligibility(tx))).availableMedicalCredits).toBe(0);
 });
 it("retains ordinary unredeemed void/reactivation semantics",async()=>{
  const s=await source(),first=await approve(s.requestId);await correct(s,1,"Unmarked");await correct(s,2,"Absent");const next=await submit(s.attendanceId,3),r=await approve(next.requestId,reviewInput(3));
  expect(r).toMatchObject({medicalCreditState:"Available",creditId:first.creditId,creditVersion:3});expect(r.creditRevisionId).not.toBeNull();expect(await fixture.admin.medicalCreditRevision.count()).toBe(3);expect(await fixture.admin.medicalCreditRedemption.count()).toBe(0);
 });
 it("serializes redemption against reset with either void-before or preserved-after outcome",async()=>{
  const s=await source();await approve(s.requestId);const p=await pending();const [r]=await Promise.all([confirm(p.id),correct(s,1,"Unmarked")]);
  const credit=await fixture.admin.medicalCarryCredit.findFirstOrThrow();expect(["VOID","REDEEMED"]).toContain(credit.state);
  expect(r.activation.package.redeemedMedicalSessions).toBe(credit.state==="REDEEMED"?1:0);expect(await fixture.admin.medicalCreditRedemption.count()).toBe(credit.state==="REDEEMED"?1:0);
 });
 it("serializes approval against redemption without losing or double-spending an earned credit",async()=>{
  const s=await source(),p=await pending();await Promise.all([approve(s.requestId),confirm(p.id)]);
  const c=await fixture.admin.medicalCarryCredit.findFirstOrThrow(),g=await fixture.admin.packageEntitlement.findFirstOrThrow({where:{kind:"RENEWAL"}});expect(["AVAILABLE","REDEEMED"]).toContain(c.state);expect(g.redeemedSessions).toBe(c.state==="REDEEMED"?1:0);
 });
 it("rolls a later AlreadyRedeemed explanation decision back when its audit fails",async()=>{
  const s=await source();await approve(s.requestId);const p=await pending();await confirm(p.id);await correct(s,1,"Present");await correct(s,2,"Absent");const next=await submit(s.attendanceId,3),input=reviewInput(3);
  const fail=vi.spyOn(audit,"appendAudit").mockRejectedValueOnce(new Error("Synthetic audit failure."));
  try{await expect(approve(next.requestId,input)).rejects.toThrow("Synthetic audit failure.");}finally{fail.mockRestore();}
  expect(await fixture.admin.absenceRequest.findUnique({where:{id:next.requestId}})).toMatchObject({state:"PENDING"});expect(await fixture.admin.absenceDecision.count()).toBe(1);expect(await fixture.admin.medicalCreditRevision.count()).toBe(2);expect(await fixture.admin.medicalCreditRedemption.count()).toBe(1);
 });
});
