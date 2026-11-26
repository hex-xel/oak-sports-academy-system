import {createHash,randomUUID} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {MODULE_EVALUATION_CHECKLISTS} from "@oak/shared";
import {createSecurityDatabase} from "../helpers/db.js";
import {attendanceSource} from "../attendance/helpers.js";
import {markAttendance} from "../../src/modules/attendance/attendance.service.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {verifyAuditChain} from "../../src/modules/audit/audit.service.js";
import {readOwnModuleChecklists,readAdminModuleChecklists,recordModuleChecklist,recoverModuleChecklist,
  readOwnModuleNextStep,chooseOwnModuleNextStep,recoverOwnModuleNextStep} from "../../src/modules/enrollment/module-checklist.service.js";
import {changeModuleProgress,readOwnModuleProgress} from "../../src/modules/enrollment/module-progress.service.js";
import {getRenewalEligibility,createRenewalCheckout,decideRenewalPayment} from "../../src/modules/enrollment/renewal.service.js";
import {renewalFoundationFixture} from "./renewal-foundation.helpers.js";

const fixture=createSecurityDatabase();
const rollback=new Error("Rollback checklist write review");
type Outcome={outcome:string;attemptId?:string;attempt?:number;replayed?:boolean};
async function record(tx:Prisma.TransactionClient,operation:string,version=0,result="Passed",criteria:string[]=[]){
  await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
  try{
    const [row]=await tx.$queryRaw<Array<{value:Outcome}>>`SELECT public.oak_module_checklist_record(
      ${fixture.alice.id}::uuid,${operation}::uuid,${version}::integer,1::integer,'2026-11-21-v1'::text,
      ${criteria}::text[],${result}::text,NULL::text,true) AS value`;
    return row!.value;
  }finally{await tx.$executeRaw`RESET ROLE`;}
}

describe("audited module checklist recording without package deductions",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it("exposes the authorized writer but keeps its attendance source helper private",async()=>{
    const [row]=await fixture.runtime.$queryRaw<Array<{allowed:boolean;source:boolean;complete:boolean}>>`SELECT has_function_privilege(current_user,
      'public.oak_module_checklist_record(uuid,uuid,integer,integer,text,text[],text,text,boolean)','EXECUTE') AS allowed,
      has_function_privilege(current_user,'public.oak_module_checklist_evidence(uuid,integer)','EXECUTE') AS source,
      has_function_privilege(current_user,'public.oak_module_checklist_complete(uuid)','EXECUTE') AS complete`;
    expect(row).toEqual({allowed:true,source:false,complete:false});
    await expect(fixture.asUser(fixture.alice.id,tx=>recordModuleChecklist(tx,fixture.alice.id,{operationId:randomUUID(),
      expectedVersion:0,module:1,checklistVersion:"2026-11-21-v1",demonstratedCriterionIds:[],result:"Passed",confirmed:true}))).rejects.toMatchObject({code:"FORBIDDEN"});
  });
  it.each(["Passed","Needs improvement"])("saves %s with ten distinct Present sources and a single notification on replay",async outcome=>{
    const source=await attendanceSource(fixture);
    const token=(await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken;
    const digest=createHash("sha256").update(token).digest("hex");
    const studentToken=(await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken;
    const studentDigest=createHash("sha256").update(studentToken).digest("hex");
    const bobToken=(await createSession(fixture.bob.id,{},fixture.runtime)).sessionToken;
    const bobDigest=createHash("sha256").update(bobToken).digest("hex");
    try{await fixture.admin.$transaction(async tx=>{
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${digest})`;
      // attendanceSource includes a reserved baseline class. Leaving it active
      // while adding ten more assignments exceeds this ten-session package and
      // causes markAttendance's balance receipt validation to reject setup.
      await tx.groupTrainingSession.update({where:{id:source.session.id},data:{state:"CANCELLED",version:2,
        cancelledAt:new Date(),cancellationReason:"Synthetic unused baseline cancellation"}});
      const operation=randomUUID();
      expect(await record(tx,operation)).toEqual({outcome:"NOT_READY"});
      expect(await record(tx,operation,0,"Passed",["punches","punches"])).toEqual({outcome:"INVALID"});
      // Structural historical sources only: publication eligibility is separately
      // covered by scheduling tests. All added records roll back together.
      for(let index=0;index<10;index++){
        const startsAt=new Date(source.aliceGrant.startsAt.getTime()+(index*100+60)*60_000);
        const session=await tx.groupTrainingSession.create({data:{ageBandId:source.band.id,ageBandVersion:1,
          coachId:source.coach.id,areaId:source.area.id,studentType:"NEW_WHITE_BELT",module:1,
          startsAt,endsAt:new Date(startsAt.getTime()+90*60_000),state:"PUBLISHED",publishedAt:new Date(),
          displaySnapshot:{coachName:source.coach.displayName,areaName:source.area.displayName},
          createdById:fixture.actor.id,updatedById:fixture.actor.id}});
        const assignment=await tx.sessionAssignment.create({data:{sessionId:session.id,studentId:fixture.alice.id,
          entitlementId:source.aliceGrant.id,eligibilitySnapshot:{},publishedAt:new Date(),createdById:fixture.actor.id}});
        await markAttendance(tx,session.id,{operationId:randomUUID(),expectedSessionVersion:1,confirmed:true,
          changes:[{assignmentId:assignment.id,expectedAttendanceVersion:0,mark:"Present"}]});
        if(index===8){
          expect(await record(tx,operation)).toEqual({outcome:"NOT_READY"});
          expect((await readAdminModuleChecklists(tx,fixture.alice.id,{})).modules[0]).toEqual({module:1,version:0,qualifyingPresentSessions:9,canRecord:false});
        }
      }
      const ready=await readAdminModuleChecklists(tx,fixture.alice.id,{});
      expect(ready).toMatchObject({eligibleStudent:true,items:[],nextCursor:null});
      expect(ready.modules[0]).toEqual({module:1,version:0,qualifyingPresentSessions:10,canRecord:true});
      expect(ready.modules[1]).toEqual({module:2,version:0,qualifyingPresentSessions:0,canRecord:false});
      await tx.$executeRawUnsafe(`CREATE FUNCTION public.oak_test_checklist_progress_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic progression insert refused' USING ERRCODE='23514'; END $$`);
      await tx.$executeRawUnsafe(`CREATE TRIGGER oak_test_checklist_progress_failure BEFORE INSERT ON public.module_progress_revisions FOR EACH ROW EXECUTE FUNCTION public.oak_test_checklist_progress_failure()`);
      await tx.$executeRawUnsafe('SAVEPOINT checklist_progress_review');
      await expect(recordModuleChecklist(tx,fixture.alice.id,{operationId:operation,expectedVersion:0,module:1,
        checklistVersion:"2026-11-21-v1",demonstratedCriterionIds:[],result:outcome,confirmed:true})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT checklist_progress_review');
      const [rolledBack]=await tx.$queryRaw<Array<{attempts:bigint;notifications:bigint;evidence:bigint;progress:bigint}>>`SELECT
        (SELECT count(*) FROM public.module_checklist_attempts) AS attempts,(SELECT count(*) FROM public.module_checklist_notifications) AS notifications,
        (SELECT count(*) FROM public.module_checklist_attendance) AS evidence,(SELECT count(*) FROM public.module_progress) AS progress`;
      expect(rolledBack).toEqual({attempts:0n,notifications:0n,evidence:0n,progress:0n});
      await tx.$executeRawUnsafe('DROP TRIGGER oak_test_checklist_progress_failure ON public.module_progress_revisions');
      await tx.$executeRawUnsafe('DROP FUNCTION public.oak_test_checklist_progress_failure()');
      const grantsBefore=await tx.packageEntitlement.count();
      const receipt=await record(tx,operation,0,outcome);
      expect(receipt).toMatchObject({outcome:"OK",attempt:1,replayed:false});
      expect(await record(tx,operation,0,outcome)).toEqual({...receipt,replayed:true});
      const safeReceipt={operationId:operation,studentId:fixture.alice.id,module:1,attemptId:receipt.attemptId,attempt:1};
      expect(await recordModuleChecklist(tx,fixture.alice.id,{operationId:operation,expectedVersion:0,module:1,
        checklistVersion:"2026-11-21-v1",demonstratedCriterionIds:[],result:outcome,confirmed:true})).toEqual(safeReceipt);
      expect(await recoverModuleChecklist(tx,operation)).toEqual(safeReceipt);
      expect(await recoverModuleChecklist(tx,randomUUID())).toBeNull();
      const assessed=await readAdminModuleChecklists(tx,fixture.alice.id,{});
      expect(assessed.modules[0]).toEqual({module:1,version:1,qualifyingPresentSessions:0,canRecord:false});
      expect(assessed.items[0]).toMatchObject({id:receipt.attemptId,result:outcome});
      expect(await record(tx,operation,0,outcome==="Passed" ? "Needs improvement" : "Passed")).toEqual({outcome:"CONFLICT"});
      expect(await record(tx,randomUUID(),0,outcome)).toEqual({outcome:"CONFLICT"});
      expect(await record(tx,randomUUID(),1,outcome)).toEqual({outcome:"NOT_READY"});
      const [saved]=await tx.$queryRaw<Array<{result:string;checklistSnapshot:unknown;demonstratedCriterionIds:unknown}>>`
        SELECT result,"checklistSnapshot","demonstratedCriterionIds" FROM public.module_checklist_attempts WHERE id=${receipt.attemptId}::uuid`;
      expect(saved).toMatchObject({result:outcome,checklistSnapshot:MODULE_EVALUATION_CHECKLISTS[1],demonstratedCriterionIds:[]});
      const [counts]=await tx.$queryRaw<Array<{evidence:bigint;notifications:bigint}>>`SELECT
        (SELECT count(*) FROM public.module_checklist_attendance WHERE "attemptId"=${receipt.attemptId}::uuid) AS evidence,
        (SELECT count(*) FROM public.module_checklist_notifications WHERE "attemptId"=${receipt.attemptId}::uuid) AS notifications`;
      expect(counts).toEqual({evidence:10n,notifications:1n});
      expect(await tx.moduleProgress.findMany({where:{userId:fixture.alice.id}})).toMatchObject([{module:1,state:"COMPLETED",version:2}]);
      expect(await tx.moduleProgressOperation.count({where:{operationId:operation}})).toBe(1);
      expect(await tx.moduleProgressRevision.count()).toBe(1);
      expect(await tx.packageEntitlement.count()).toBe(grantsBefore);
      const [belts]=await tx.$queryRaw<Array<{promotions:bigint}>>`SELECT count(*) AS promotions FROM public.yellow_belt_promotions`;
      expect(belts?.promotions).toBe(0n);
      expect((await tx.packageEntitlement.findUniqueOrThrow({where:{id:source.aliceGrant.id}})).usedSessions).toBe(10);
      expect(verifyAuditChain(await tx.auditLog.findMany({orderBy:{timestamp:"asc"}})).valid).toBe(true);
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${studentDigest})`;
      const own=await readOwnModuleChecklists(tx,{});
      expect(own.items).toHaveLength(1);
      expect(own.items[0]).toMatchObject({id:receipt.attemptId,result:outcome,
        guidance:{proceedTo:"Module 2",recommendedAction:outcome==="Passed" ? "proceed" : "repeat"}});
      expect((await readOwnModuleProgress(tx,{})).modules[0]).toMatchObject({module:1,state:"Completed",version:2});
      const attempt=receipt.attemptId!;
      expect(await readOwnModuleNextStep(tx,attempt)).toEqual({studentId:fixture.alice.id,attemptId:attempt,canChoose:true,version:0,choice:null});
      const choiceInput={operationId:randomUUID(),expectedVersion:0,choice:"repeat",confirmed:true};
      const repeated=await chooseOwnModuleNextStep(tx,attempt,choiceInput);
      expect(repeated).toMatchObject({studentId:fixture.alice.id,attemptId:attempt,choice:"repeat",version:1});
      const repeatEligibility=await getRenewalEligibility(tx);
      expect(repeatEligibility).toMatchObject({repeatModule1Available:true,eligibility:{eligible:true}});
      expect(repeatEligibility.offers.map(item=>item.code)).toEqual(["MODULE_1_GROUP_RENEWAL"]);
      const repeatOffer=repeatEligibility.offers[0]!;
      const [destination]=await tx.$queryRaw<Array<{value:unknown}>>`SELECT "destinationSnapshot" AS value FROM public.enrollment_checkouts WHERE id=(SELECT p."checkoutId" FROM public.enrollment_payments p JOIN public.student_enrollments e ON e."paymentId"=p.id WHERE e."userId"=${fixture.alice.id}::uuid)`;
      const quoteIntent={operationId:randomUUID(),offerId:repeatOffer.id,offerVersion:repeatOffer.version,expectedCurrentPackageVersion:repeatEligibility.currentPackageVersion!,
        expectedProgressVersion:repeatEligibility.progressVersion,frequency:2,availability:"weekday"};
      const repeatedQuote=await createRenewalCheckout(tx,quoteIntent,destination!.value as import("@oak/shared").PaymentDestinationSnapshot);
      expect(repeatedQuote).toMatchObject({module:1,program:null,offer:{code:"MODULE_1_GROUP_RENEWAL"}});
      await tx.$executeRaw`SAVEPOINT repeat_module_1_activation`;
      const repeatPayment=await renewalFoundationFixture(fixture).claim(tx,{id:repeatedQuote.id,userId:fixture.alice.id,offerId:repeatOffer.id,amount:repeatOffer.amountDueCentavos});
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${digest})`;
      expect(await decideRenewalPayment(tx,repeatPayment,{operationId:randomUUID(),expectedVersion:1,decision:"CONFIRM",confirmed:true})).toMatchObject({activation:{package:{module:1,totalSessions:10}}});
      expect(await tx.$queryRaw`SELECT public.oak_schedule_paid_module(${fixture.alice.id}::uuid) AS module`).toEqual([{module:1}]);
      expect(await tx.moduleProgress.findFirst({where:{userId:fixture.alice.id,module:1}})).toMatchObject({state:"COMPLETED",version:2});
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT repeat_module_1_activation`;
      expect(await chooseOwnModuleNextStep(tx,attempt,choiceInput)).toEqual(repeated);
      await expect(chooseOwnModuleNextStep(tx,attempt,{...choiceInput,choice:"proceed"})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
      const proceeding=await chooseOwnModuleNextStep(tx,attempt,{operationId:randomUUID(),expectedVersion:1,choice:"proceed",confirmed:true});
      expect(proceeding).toMatchObject({choice:"proceed",version:2});
      expect((await getRenewalEligibility(tx)).offers.map(item=>item.code)).toEqual(["MODULE_2_GROUP_RENEWAL"]);
      expect(await createRenewalCheckout(tx,quoteIntent,destination!.value as import("@oak/shared").PaymentDestinationSnapshot)).toEqual(repeatedQuote);
      expect(await chooseOwnModuleNextStep(tx,attempt,choiceInput)).toEqual(repeated);
      expect(await recoverOwnModuleNextStep(tx,choiceInput.operationId)).toEqual(repeated);
      expect(await readOwnModuleNextStep(tx,attempt)).toMatchObject({canChoose:true,version:2,choice:proceeding});
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${bobDigest})`;
      expect(await readOwnModuleNextStep(tx,attempt)).toEqual({studentId:fixture.bob.id,attemptId:attempt,canChoose:false,version:0,choice:null});
      expect(await recoverOwnModuleNextStep(tx,choiceInput.operationId)).toBeNull();
      await expect(chooseOwnModuleNextStep(tx,attempt,{operationId:randomUUID(),expectedVersion:0,choice:"proceed",confirmed:true})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${digest})`;
      await changeModuleProgress(tx,fixture.alice.id,"1",{operationId:randomUUID(),expectedVersion:2,confirmed:true,
        reason:"Synthetic later assessed-stage correction"},"REVERSE");
      expect(await record(tx,operation,0,outcome)).toEqual({...receipt,replayed:true});
      expect((await tx.moduleProgress.findFirstOrThrow({where:{userId:fixture.alice.id,module:1}})).state).toBe("IN_PROGRESS");
      expect(await tx.moduleProgressRevision.count()).toBe(2);
      expect(await tx.$queryRaw`SELECT "attemptId" FROM public.module_checklist_notifications`).toHaveLength(1);
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${studentDigest})`;
      expect(await readOwnModuleNextStep(tx,attempt)).toMatchObject({canChoose:false,version:2,choice:proceeding});
      await expect(chooseOwnModuleNextStep(tx,attempt,{operationId:randomUUID(),expectedVersion:2,choice:"repeat",confirmed:true})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
      expect(await chooseOwnModuleNextStep(tx,attempt,choiceInput)).toEqual(repeated);
      const [choices]=await tx.$queryRaw<Array<{count:bigint}>>`SELECT count(*) FROM public.module_checklist_choices`;
      expect(choices?.count).toBe(2n);
      expect(await tx.packageEntitlement.count()).toBe(grantsBefore);
      expect((await tx.packageEntitlement.findUniqueOrThrow({where:{id:source.aliceGrant.id}})).usedSessions).toBe(10);
      expect(verifyAuditChain(await tx.auditLog.findMany({orderBy:{timestamp:"asc"}})).valid).toBe(true);
      throw rollback;
    },{timeout:30_000});
    throw new Error("Expected checklist fixture transaction to roll back.");
    }catch(error){if(error!==rollback) throw error;}
  },30_000);
});
