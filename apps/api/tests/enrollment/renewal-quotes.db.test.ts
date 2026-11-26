import { randomUUID } from "node:crypto";
import { afterAll,beforeAll,beforeEach,describe,expect,it } from "vitest";
import type { CreateRenewalCheckoutRequest,RenewalCheckout,StudentRenewalProgress } from "@oak/shared";
import { createSecurityDatabase } from "../helpers/db.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";
import { createRenewalCheckout,getRenewalEligibility,recoverRenewalCheckout } from "../../src/modules/enrollment/renewal.service.js";
import { updateOfferFee } from "../../src/modules/enrollment/training-admin.service.js";
import { changeModuleProgress } from "../../src/modules/enrollment/module-progress.service.js";
import { schedulingFixture } from "../scheduling/helpers.js";
import { attendanceInput,ownAttendanceResult,secondAttendanceClass } from "../attendance/helpers.js";
import { markAttendance } from "../../src/modules/attendance/attendance.service.js";
import { medicalRedemptionFixture } from "./medical-redemption-foundation.helpers.js";
import { checkClosedRenewalDeployment } from "../../scripts/helpers/renewal-security.js";
const fixture=createSecurityDatabase({concurrency:true}),helpers=renewalFoundationFixture(fixture),medical=medicalRedemptionFixture(fixture);
const destination={mode:"synthetic" as const,gcash:{payeeName:"Synthetic Quote Payee",assetVersion:"a".repeat(64)},qrPh:{payeeName:"Synthetic Quote Payee",assetVersion:"b".repeat(64)}};
function defaults(){for(const suffix of ["1","2","3"])fixture.ownEnrollmentOffer(`00700000-0000-4000-8000-00000000000${suffix}`);}
function own(q:RenewalCheckout){fixture.ownRenewalRecord("enrollment_checkouts",q.id);fixture.ownRenewalRecord("renewal_checkout_context",q.id);return q;}
function input(s:StudentRenewalProgress){return {operationId:randomUUID(),offerId:s.offers[0]!.id,offerVersion:s.offers[0]!.version,
 expectedCurrentPackageVersion:s.currentPackageVersion!,expectedProgressVersion:s.progressVersion,frequency:3 as const,availability:"weekend" as const};}
const read=()=>{defaults();return fixture.asUser(fixture.alice.id,tx=>getRenewalEligibility(tx));};
const quote=(request:CreateRenewalCheckoutRequest,qr:typeof destination|null=destination)=>fixture.asUser(fixture.alice.id,async tx=>own(await createRenewalCheckout(tx,request,qr)));
const expired=()=>helpers.source(false,new Date(Date.now()-60*86400000));
describe("own immutable renewal quotes with no payment or spending",()=>{
 beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
 it("reports no package and too early without creating a quote; checks expiry against the trusted clock",async()=>{
  expect((await read()).eligibility).toEqual({eligible:false,reason:"NoPackage"});await helpers.source();const s=await read();
  expect(s.eligibility).toEqual({eligible:false,reason:"TooEarly"});expect(s.currentPackage).toMatchObject({cycle:0,kind:"FIRST",module:1,totalSessions:10,usedSessions:0});
  await expect(quote(input(s))).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});expect(await fixture.admin.renewalCheckoutContext.count()).toBe(0);
 });
 it("freezes repeat Module1 fee/choices and retains the original quote after prospective fee changes or missing QR configuration",async()=>{
  const source=await expired();const s=await read();expect(s.eligibility).toEqual({eligible:true,reason:"Expired"});const request=input(s);const first=await quote(request);
  expect(first).toMatchObject({module:1,program:null,frequency:3,availability:"weekend",estimatedMedicalCredits:0,offer:{amountDueCentavos:399900,includesUniform:false}});
  const fee = await fixture.asUser(fixture.actor.id, tx => updateOfferFee(tx, first.offer.id,
    { expectedVersion: first.offer.version, amountDueCentavos: 409900, confirmed: true }));
  expect(fee).toMatchObject({ amountDueCentavos: 409900, version: first.offer.version + 1, includesUniform: false });
  expect((await quote(input(await read()))).offer.amountDueCentavos).toBe(409900);
  expect(await quote(request,null)).toEqual(first);expect(await fixture.asUser(fixture.alice.id,tx=>recoverRenewalCheckout(tx,request.operationId))).toEqual(first);
  await expect(quote({...request,operationId:randomUUID()})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
  await expect(quote({...request,frequency:2})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
  expect(await fixture.asUser(fixture.bob.id,tx=>recoverRenewalCheckout(tx,request.operationId))).toBeNull();
  expect(await fixture.admin.enrollmentPayment.count()).toBe(1);expect(await fixture.admin.renewalActivation.count()).toBe(0);
  expect((await fixture.admin.enrollmentCurrentPackage.findUniqueOrThrow({where:{enrollmentId:source.enrollmentId}})).entitlementId).toBe(source.grantId);
  expect(await fixture.admin.auditLog.count({where:{action:"RENEWAL_CHECKOUT_CREATED"}})).toBe(2);await checkClosedRenewalDeployment(fixture.admin);
 });
 it("requires a new progression quote after assessment while original replay stays Module1",async()=>{
  await expired();const old=input(await read());const first=await quote(old);
  const r=await fixture.asUser(fixture.actor.id,tx=>changeModuleProgress(tx,fixture.alice.id,"1",{operationId:randomUUID(),expectedVersion:1,confirmed:true,assessmentNote:"Synthetic module assessment."},"COMPLETE"));
  fixture.ownRenewalRecord("module_progress",r.progressId);fixture.ownRenewalRecord("module_progress_operations",r.operationId);fixture.ownRenewalRecord("module_progress_revisions",r.revisionId);
  expect(await quote(old)).toEqual(first);await expect(quote({...old,operationId:randomUUID()})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
  const next=await read();expect(next.progressVersion).toBe(2);expect(next.offers[0]?.code).toBe("MODULE_2_GROUP_RENEWAL");expect((await quote(input(next))).module).toBe(2);
 });
 it("supports Experienced Group choices and refuses module/program authority or stale package versions",async()=>{
  await helpers.source(true,new Date(Date.now()-60*86400000));const s=await read();const request={...input(s),program:"poomsae" as const};
  expect((await quote(request))).toMatchObject({module:null,program:"poomsae",offer:{code:"EXPERIENCED_GROUP_RENEWAL"}});
  await expect(quote(input(s))).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
  await expect(quote({...request,operationId:randomUUID(),expectedCurrentPackageVersion:2})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
  await expect(quote({...request,operationId:randomUUID(),module:2} as never)).rejects.toThrow();
 });
 it("serializes concurrent identical quote intents into one original quote and audit",async()=>{
  await expired();const request=input(await read());const results=await Promise.all([quote(request),quote(request)]);expect(results[0]).toEqual(results[1]);
  expect(await fixture.admin.renewalCheckoutContext.count()).toBe(1);expect(await fixture.admin.auditLog.count({where:{action:"RENEWAL_CHECKOUT_CREATED"}})).toBe(1);
 });
 it("reports estimates without reserving or redeeming credits and preserves the frozen earlier estimate",async()=>{
  const seed=await schedulingFixture(fixture,{confirmationAt:new Date(Date.now()-60*86400000),sessionAt:new Date(Date.now()-45*86400000)});
  const s=await read();const request=input(s);const first=await quote(request);expect(first.estimatedMedicalCredits).toBe(0);
  await fixture.admin.$transaction(tx=>medical.availableCredit(tx,seed));const after=await read();expect(after.availableMedicalCredits).toBe(1);
  expect(await quote(request)).toEqual(first);expect((await quote(input(after))).estimatedMedicalCredits).toBe(1);
  expect(await fixture.admin.medicalCarryCredit.count({where:{state:"AVAILABLE"}})).toBe(1);expect(await fixture.admin.medicalCreditRedemption.count()).toBe(0);
 });
 it("opens before expiry only after actual attendance consumes all sessions",async()=>{
  const seed=await schedulingFixture(fixture,{confirmationAt:new Date(Date.now()-2*86400000),sessionAt:new Date(Date.now()-24*3600000)});
  for(let i=0;i<10;i++){
   const row=i===0?{session:seed.session,assignment:seed.alice}:await secondAttendanceClass(fixture,{...seed,session:{...seed.session,endsAt:new Date(seed.session.endsAt.getTime()+(i-1)*120*60000)}});
   const request=attendanceInput(fixture,[{assignmentId:row.assignment.id,expectedAttendanceVersion:0,mark:"Present"}]);
   ownAttendanceResult(fixture,await fixture.asUser(fixture.actor.id,tx=>markAttendance(tx,row.session.id,request)));
   if(i===8)expect((await read()).eligibility.reason).toBe("TooEarly");
  }
  const s=await read();expect(s.eligibility).toEqual({eligible:true,reason:"Exhausted"});expect(s.currentPackage).toMatchObject({usedSessions:10,remainingSessions:0});
  expect((await quote(input(s))).module).toBe(1);
 });
 it("rolls quote/context/audit back with the caller and blocks new quotes across an existing Pending claim",async()=>{
  const source=await expired();const s=await read();const marker=new Error("Intentional quote rollback.");const request=input(s);
  await expect(fixture.asUser(fixture.alice.id,async tx=>{own(await createRenewalCheckout(tx,request,destination));throw marker;})).rejects.toBe(marker);
  expect(await fixture.admin.renewalCheckoutContext.count()).toBe(0);expect(await fixture.admin.auditLog.count()).toBe(0);
  const pendingReference=`PENDING-${randomUUID()}`;
  await fixture.admin.enrollmentPayment.create({data:{userId:source.userId,checkoutId:source.checkoutId,amountSentCentavos:649900,method:"GCASH",reference:pendingReference,canonicalReference:pendingReference.toUpperCase(),operationId:randomUUID(),payloadHash:"c".repeat(64)}});
  expect((await read()).hasPendingPayment).toBe(true);await expect(quote({...request,operationId:randomUUID()})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
 });
});
