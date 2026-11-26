import { randomUUID } from "node:crypto";
import { afterAll,beforeAll,beforeEach,describe,expect,it } from "vitest";
import type { ModuleProgressReceipt } from "@oak/shared";
import { createSecurityDatabase } from "../helpers/db.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";
import { changeModuleProgress,readModuleProgress,readOwnModuleProgress } from "../../src/modules/enrollment/module-progress.service.js";
const fixture=createSecurityDatabase({concurrency:true}),helpers=renewalFoundationFixture(fixture);
const complete=()=>({operationId:randomUUID(),expectedVersion:1,confirmed:true as const,assessmentNote:"Synthetic assessed checkpoint."});
const reverse=()=>({operationId:randomUUID(),expectedVersion:2,confirmed:true as const,reason:"Synthetic checkpoint correction."});
function own(r:ModuleProgressReceipt){fixture.ownRenewalRecord("module_progress",r.progressId);fixture.ownRenewalRecord("module_progress_operations",r.operationId);fixture.ownRenewalRecord("module_progress_revisions",r.revisionId);return r;}
const finish=(input=complete())=>fixture.asUser(fixture.actor.id,async tx=>own(await changeModuleProgress(tx,fixture.alice.id,"1",input,"COMPLETE")));
describe("phase3 assessed module regression boundary",()=>{
 beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
 it("returns one original receipt for two concurrent identical operations with one revision and one audit",async()=>{
  await helpers.source();const input=complete();const [one,two]=await Promise.all([finish(input),finish(input)]);
  expect(two).toEqual(one);expect(await fixture.admin.moduleProgressRevision.count()).toBe(1);expect(await fixture.admin.moduleProgressOperation.count()).toBe(1);
  expect(await fixture.admin.auditLog.count({where:{targetEntity:"ModuleProgress"}})).toBe(1);
 });
 it("does not treat another Student UUID or direct runtime SQL as assessment authority",async()=>{
  await helpers.source();const input=complete();
  await expect(fixture.asUser(fixture.actor.id,tx=>changeModuleProgress(tx,fixture.bob.id,"1",input,"COMPLETE"))).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
  await expect(fixture.asUser(fixture.alice.id,tx=>tx.$queryRaw`SELECT public.oak_module_change(${fixture.alice.id}::uuid,1,'COMPLETE',${input.operationId}::uuid,1,'Synthetic forbidden assessment',true)`)).rejects.toMatchObject({code:"P2010",meta:{code:"42501"}});
  expect(await fixture.admin.moduleProgress.count()).toBe(0);expect(await fixture.admin.moduleProgressOperation.count()).toBe(0);
 });
 it("serializes assessment against structural quote creation and rejects an old progression snapshot after completion",async()=>{
  const source=await helpers.source();
  // Renewal routes remain closed: this privileged constructor exercises the
  // approved future writer's common gate and existing context constraints only.
  const quote=fixture.admin.$transaction(async tx=>{
   await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended('renewal-student:'||${source.userId}::text,0))`;
   return helpers.quote(tx,source,{progressVersion:1});
  });
  const [assessed,quoted]=await Promise.allSettled([finish(),quote]);expect(assessed.status).toBe("fulfilled");
  if(quoted.status==="fulfilled"){
   const snapshot=await fixture.admin.renewalCheckoutContext.findUniqueOrThrow({where:{checkoutId:quoted.value.id}});
   expect(snapshot).toMatchObject({module:1,progressVersion:1});
  }else expect(quoted.reason).toMatchObject({code:"P2010",meta:{code:"23514"}});
  await expect(helpers.rollback(async tx=>{await helpers.quote(tx,source,{module2Offer:true,module:2,progressVersion:1});})).rejects.toMatchObject({code:"P2010",meta:{code:"23514"}});
  await helpers.rollback(async tx=>{const q=await helpers.quote(tx,source,{module2Offer:true,module:2,progressVersion:2});
   expect(await tx.renewalCheckoutContext.findUniqueOrThrow({where:{checkoutId:q.id}})).toMatchObject({module:2,progressVersion:2});});
  expect(await fixture.admin.enrollmentPayment.count({where:{purpose:"RENEWAL"}})).toBe(0);
 });
 it("protects completion while a structural Pending Module2 claim concurrently becomes Confirmed",async()=>{
  const source=await helpers.source();await finish();const old=await fixture.admin.packageEntitlement.findUniqueOrThrow({where:{id:source.grantId}});
  const setup=await fixture.admin.$transaction(async tx=>{const q=await helpers.quote(tx,source,{module2Offer:true,module:2,progressVersion:2});const payment=await helpers.claim(tx,q);return {q,payment};});
  // This is committed owned fixture setup, not an implemented activation RPC.
  const activation=fixture.admin.$transaction(async tx=>{
   await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended('renewal-student:'||${source.userId}::text,0))`;
   return helpers.activate(tx,source,setup.q,setup.payment);
  });
  const correction=fixture.asUser(fixture.actor.id,tx=>changeModuleProgress(tx,source.userId,"1",reverse(),"REVERSE"));
  const [activated,corrected]=await Promise.allSettled([activation,correction]);expect(activated.status).toBe("fulfilled");
  expect(corrected).toMatchObject({status:"rejected",reason:{code:"ENROLLMENT_CONFLICT"}});
  expect(await fixture.admin.enrollmentPayment.findUniqueOrThrow({where:{id:setup.payment}})).toMatchObject({status:"CONFIRMED"});
  expect(await fixture.admin.packageEntitlement.findUniqueOrThrow({where:{id:source.grantId}})).toEqual(old);
  const admin=await fixture.asUser(fixture.actor.id,tx=>readModuleProgress(tx,source.userId,{}));
  const student=await fixture.asUser(source.userId,tx=>readOwnModuleProgress(tx,{}));
  expect(admin.modules[0]).toMatchObject({version:2,state:"Completed",canReverse:false});expect(admin.history).toHaveLength(1);
  expect(student.modules[0]).toMatchObject({version:2,state:"Completed"});expect(student.history).toHaveLength(1);
  expect(JSON.stringify(student)).not.toContain("Synthetic assessed checkpoint");
  expect(await fixture.admin.auditLog.count({where:{targetEntity:"ModuleProgress"}})).toBe(1);
 });
});
