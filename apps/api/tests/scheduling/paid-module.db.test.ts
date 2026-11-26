import {createHash,randomUUID} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {renewalFoundationFixture} from "../enrollment/renewal-foundation.helpers.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {changeModuleProgress} from "../../src/modules/enrollment/module-progress.service.js";
import {schedulingFixture} from "./helpers.js";

const fixture=createSecurityDatabase();const helpers=renewalFoundationFixture(fixture);
const rollback=new Error("Rollback paid module review");
async function context(tx:Prisma.TransactionClient,userId:string){
  const token=(await createSession(userId,{},fixture.runtime)).sessionToken;
  const hash=createHash("sha256").update(token).digest("hex");
  await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${hash})`;
}
async function read(tx:Prisma.TransactionClient,studentId:string){
  await tx.$executeRaw`SET LOCAL ROLE oak_scheduling_owner`;
  const [row]=await tx.$queryRaw<Array<{module:number|null}>>`SELECT public.oak_schedule_paid_module(${studentId}::uuid) AS module`;
  await tx.$executeRaw`RESET ROLE`;return row?.module;
}

describe("private current paid-module source",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it.each(["white","group","elite"] as const)("derives module only for the paid Newly White Belt source (%s)",async kind=>{
    await helpers.source(kind!=="white",new Date(),kind==="elite");
    await expect(fixture.admin.$transaction(async tx=>{
      await context(tx,fixture.actor.id);
      expect(await read(tx,fixture.alice.id)).toBe(kind==="white" ? 1 : null);
      expect(await read(tx,fixture.bob.id)).toBeNull();
      expect(await read(tx,randomUUID())).toBeNull();
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it.each([1,2])("uses confirmed renewal activation, not a pending Module %s quote",async module=>{
    const source=await helpers.source();
    if(module===2){
      const receipt=await fixture.asUser(fixture.actor.id,tx=>changeModuleProgress(tx,fixture.alice.id,"1",{
        operationId:randomUUID(),expectedVersion:1,confirmed:true,assessmentNote:"Synthetic assessed completion."},"COMPLETE"));
      fixture.ownRenewalRecord("module_progress",receipt.progressId);
      fixture.ownRenewalRecord("module_progress_revisions",receipt.revisionId);
      fixture.ownRenewalRecord("module_progress_operations",receipt.operationId);
    }
    await expect(fixture.admin.$transaction(async tx=>{
      await context(tx,fixture.actor.id);
      const quote=await helpers.quote(tx,source,{module,module2Offer:module===2,progressVersion:module===2 ? 2 : 1,availability:"weekday"});
      const claim=await helpers.claim(tx,quote);
      expect(await read(tx,fixture.alice.id)).toBe(1);
      await helpers.activate(tx,source,quote,claim);
      expect(await read(tx,fixture.alice.id)).toBe(module);
      const band=await tx.schedulingAgeBand.create({data:{id:randomUUID(),code:"AGE_16_PLUS",minAge:16,maxAge:null}});
      await tx.studentProfile.create({data:{applicationId:(await tx.enrollmentCheckout.findUniqueOrThrow({where:{id:source.checkoutId}})).applicationId,
        firstName:"Synthetic",surname:"Module Student",gender:"female",dateOfBirth:new Date("2000-01-01"),ageAtSubmission:26,
        mobile:"9170000000",houseAndLot:"Synthetic",barangay:"Synthetic",municipality:"Taguig",province:"Metro Manila",validIdType:"school-id"}});
      const begins=new Date(Date.now()+86_400_000);begins.setUTCHours(1,0,0,0);
      while([0,6].includes(begins.getUTCDay())) begins.setUTCDate(begins.getUTCDate()+1);
      const ends=new Date(begins.getTime()+3_600_000);
      await tx.$executeRaw`SET LOCAL ROLE oak_scheduling_owner`;
      for(const proposed of [1,2,3]){
        const [row]=await tx.$queryRaw<Array<{value:{eligible:boolean;reason?:string}}>>`SELECT public.oak_schedule_module_candidate(
          ${fixture.alice.id}::uuid,${begins},${ends},${band.id}::uuid,'NEW_WHITE_BELT'::public."RegistrationStudentType",NULL,NULL,clock_timestamp(),${proposed}::integer) AS value`;
        expect(row?.value).toMatchObject(proposed===module ? {eligible:true} : {eligible:false,reason:"TRAINING_TYPE"});
      }
      await tx.$executeRaw`RESET ROLE`;
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it("denies runtime execution and refuses a Student through the internal owner role",async()=>{
    await helpers.source();
    await expect(fixture.asUser(fixture.actor.id,tx=>tx.$queryRaw`SELECT public.oak_schedule_paid_module(${fixture.alice.id}::uuid)`)).rejects.toThrow();
    await expect(fixture.asUser(fixture.actor.id,tx=>tx.$queryRaw`SELECT public.oak_schedule_module_candidate(
      ${fixture.alice.id}::uuid,clock_timestamp(),clock_timestamp()+interval '1 hour',${randomUUID()}::uuid,
      'NEW_WHITE_BELT'::public."RegistrationStudentType",NULL,NULL,clock_timestamp(),1)`)).rejects.toThrow();
    await expect(fixture.admin.$transaction(async tx=>{
      await context(tx,fixture.alice.id);
      await read(tx,fixture.alice.id);
    })).rejects.toThrow();
  });
  it("retains historical null identity and constrains explicit modules to Newly White Belt Group classes",async()=>{
    const seed=await schedulingFixture(fixture);
    expect(seed.session.module).toBeNull();
    for(const module of [1,2]){
      await expect(fixture.admin.$transaction(async tx=>{
        expect(await tx.groupTrainingSession.update({where:{id:seed.session.id},data:{module,version:2}})).toMatchObject({module});
        throw rollback;
      })).rejects.toBe(rollback);
    }
    for(const data of [{module:3},{module:1,studentType:"EXPERIENCED" as const,program:"mixed"},
      {module:1,studentType:"EXPERIENCED" as const,program:"mixed",classType:"ELITE",capacity:1}]){
      await expect(fixture.admin.$transaction(tx=>tx.groupTrainingSession.update({where:{id:seed.session.id},data:{...data,version:2}}))).rejects.toThrow();
    }
    expect((await fixture.admin.groupTrainingSession.findUniqueOrThrow({where:{id:seed.session.id}})).module).toBeNull();
  });
});
