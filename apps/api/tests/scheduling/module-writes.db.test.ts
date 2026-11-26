import {createHash,randomUUID} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {paidSchedulingFixture} from "./helpers.js";
import {renewalFoundationFixture} from "../enrollment/renewal-foundation.helpers.js";
import {changeModuleProgress} from "../../src/modules/enrollment/module-progress.service.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {listOwnSchedule,listOwnScheduleChanges,getNextOwnSession} from "../../src/modules/scheduling/student-schedule.service.js";
import {createTrainingDraft} from "../../src/modules/scheduling/scheduling.service.js";
import {getAdminTrainingSession} from "../../src/modules/scheduling/scheduling-admin.service.js";

const fixture=createSecurityDatabase();const helpers=renewalFoundationFixture(fixture);
const rollback=new Error("Rollback explicit session module review");
type Row={outcome:string;receipt:{targetId:string;version:number;eventIds:string[]}};
async function scoped(module:1|2,run:(tx:Prisma.TransactionClient,input:Record<string,unknown>,hashes:{admin:string;student:string})=>Promise<void>){
  const seed=await paidSchedulingFixture(fixture,3);
  if(module===2) for(const student of seed.studentIds){
    const receipt=await fixture.asUser(fixture.actor.id,tx=>changeModuleProgress(tx,student,"1",{
      operationId:randomUUID(),expectedVersion:1,confirmed:true,assessmentNote:"Synthetic assessed completion."},"COMPLETE"));
    fixture.ownRenewalRecord("module_progress",receipt.progressId);fixture.ownRenewalRecord("module_progress_revisions",receipt.revisionId);
    fixture.ownRenewalRecord("module_progress_operations",receipt.operationId);
  }
  const hash=createHash("sha256").update((await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken).digest("hex");
  const studentHash=createHash("sha256").update((await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken).digest("hex");
  const sources:Array<Awaited<ReturnType<typeof helpers.sourceForGrant>>>=[];
  // These identities came from this test's newly created, registered roster.
  // Keep the shared Alice/Bob-only lookup guard unchanged.
  if(module===2) for(const student of seed.studentIds){
    const grant=await fixture.admin.packageEntitlement.findFirstOrThrow({where:{userId:student,kind:"FIRST"},
      include:{enrollment:{include:{payment:true}}}});
    const payment=grant.enrollment.payment;
    if(grant.enrollment.userId!==student || payment.userId!==student || payment.status!=="CONFIRMED"){
      throw new Error("Owned scheduling roster paid source mismatch.");
    }
    sources.push({userId:student,enrollmentId:grant.enrollmentId,grantId:grant.id,checkoutId:payment.checkoutId,
      paymentId:payment.id,reference:payment.reference});
  }
  await expect(fixture.admin.$transaction(async tx=>{
    for(const source of sources){
      const quote=await helpers.quote(tx,source,{module:2,module2Offer:true,progressVersion:2,availability:"weekday"});
      await helpers.activate(tx,source,quote,await helpers.claim(tx,quote));
    }
    await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${hash})`;
    await run(tx,{...seed.input,module},{admin:hash,student:studentHash});throw rollback;
  })).rejects.toBe(rollback);
}
async function draft(tx:Prisma.TransactionClient,input:Record<string,unknown>,operation:string=randomUUID(),target?:string,version?:number){
  await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
  const [row]=await tx.$queryRaw<Row[]>`SELECT * FROM public.oak_schedule_draft(${operation}::uuid,${target??null}::uuid,${version??null}::integer,${JSON.stringify(input)}::jsonb)`;
  await tx.$executeRaw`RESET ROLE`;return row!;
}

describe("restricted explicit Module 1/2 scheduling writes",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it.each([1,2] as const)("accepts Module %s through the real service schema and returns its recorded Admin identity",async module=>{
    await scoped(module,async(tx,input)=>{
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const receipt=await createTrainingDraft(tx,{...input,operationId:randomUUID()});
      expect(await getAdminTrainingSession(tx,receipt.targetId)).toMatchObject({module,trainingKind:module===2 ? "module-2-group" : "module-1-group"});
      await tx.$executeRaw`RESET ROLE`;
    });
  });
  it.each([1,2] as const)("saves, replays, publishes and revises a paid Module %s roster",async module=>{
    await scoped(module,async(tx,input,hashes)=>{
      const operation=randomUUID();const first=await draft(tx,input,operation);expect(first.outcome).toBe("OK");
      expect(await draft(tx,input,operation)).toEqual(first);
      expect(await draft(tx,{...input,module:module===1 ? 2 : 1},operation)).toMatchObject({outcome:"CONFLICT"});
      const id=first.receipt.targetId;
      expect(await tx.groupTrainingSession.findUniqueOrThrow({where:{id}})).toMatchObject({module,state:"DRAFT",version:1});
      const {module:ignored,...omitted}=input;void ignored;
      expect(await draft(tx,omitted,randomUUID(),id,1)).toMatchObject({outcome:"CONFLICT"});
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const [published]=await tx.$queryRaw<Row[]>`SELECT * FROM public.oak_schedule_publish(${id}::uuid,${randomUUID()}::uuid,1,true)`;
      await tx.$executeRaw`RESET ROLE`;expect(published?.outcome).toBe("OK");
      const events=await tx.scheduleRecipientEvent.findMany({where:{sessionId:id}});
      expect(events).toHaveLength(3);
      for(const event of events) expect(event.afterSnapshot).toMatchObject({trainingKind:module===2 ? "module-2-group" : "module-1-group"});
      const kind=module===2 ? "module-2-group" : "module-1-group";
      await tx.$executeRaw`SET LOCAL ROLE oak_attendance_owner`;
      const [summary]=await tx.$queryRaw<Array<{value:{trainingKind:string}}>>`SELECT public.oak_attendance_session_summary(s,clock_timestamp()) AS value
        FROM public.group_training_sessions s WHERE s.id=${id}::uuid`;
      expect(summary?.value.trainingKind).toBe(kind);
      await tx.$executeRaw`RESET ROLE`;
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${hashes.student})`;
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const day=new Date(Date.parse(String(input.startsAt))+8*3_600_000).toISOString().slice(0,10);
      const own=await listOwnSchedule(tx,{from:day,to:day,limit:20});
      expect(own.studentId).toBe(fixture.alice.id);
      expect(own.items.find(row=>row.id===id)).toMatchObject({trainingKind:kind,program:null});
      expect(await getNextOwnSession(tx,new Date())).toMatchObject({id,trainingKind:kind});
      expect((await listOwnScheduleChanges(tx,{limit:20})).items.find(row=>row.sessionId===id)?.after).toMatchObject({trainingKind:kind});
      await tx.$executeRaw`RESET ROLE`;
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${hashes.admin})`;
      const revised={...input,startsAt:new Date(Date.parse(String(input.startsAt))+3_600_000).toISOString()};
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const [mismatch]=await tx.$queryRaw<Row[]>`SELECT * FROM public.oak_schedule_revise(${randomUUID()}::uuid,${id}::uuid,2,
        ${JSON.stringify({...revised,module:module===1 ? 2 : 1})}::jsonb,'Synthetic wrong module',true)`;
      expect(mismatch?.outcome).toBe("INELIGIBLE");
      const [change]=await tx.$queryRaw<Row[]>`SELECT * FROM public.oak_schedule_revise(${randomUUID()}::uuid,${id}::uuid,2,${JSON.stringify(revised)}::jsonb,'Synthetic schedule change',true)`;
      await tx.$executeRaw`RESET ROLE`;expect(change?.outcome).toBe("OK");
      expect(await tx.groupTrainingSession.findUniqueOrThrow({where:{id}})).toMatchObject({module,state:"PUBLISHED",version:3});
      expect(await tx.scheduleRecipientEvent.count({where:{sessionId:id}})).toBe(6);
    });
  });
  it("refuses unpaid module substitutions, Module 3 and Experienced module forgery",async()=>{
    await scoped(1,async(tx,input)=>{
      expect(await draft(tx,{...input,module:2})).toMatchObject({outcome:"INELIGIBLE"});
      for(const patch of [{module:3},{module:"1"},{module:null},{module:1,studentType:"experienced",program:"mixed"},
        {module:1,classType:"ELITE",capacity:1,studentType:"experienced",program:"mixed"}]){
        expect(await draft(tx,{...input,...patch})).toMatchObject({outcome:"INVALID"});
      }
      expect(await tx.groupTrainingSession.count({where:{module:{not:null}}})).toBe(0);
    });
  });
});
