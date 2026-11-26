import {createHash,randomUUID} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {schedulingFixture} from "./helpers.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {createSchedulingAvailabilityPair,updateSchedulingAvailabilityPair} from "../../src/modules/scheduling/configuration.service.js";
import {getSchedulingOperation} from "../../src/modules/scheduling/scheduling-admin.service.js";
import {verifyAuditChain} from "../../src/modules/audit/audit.service.js";
const fixture=createSecurityDatabase();const rollback=new Error("Rollback paired availability review");
async function scoped(run:(tx:Prisma.TransactionClient,input:{operationId:string;coachId:string;areaId:string;startsAt:string;endsAt:string})=>Promise<void>){
  const source=await schedulingFixture(fixture);
  const token=(await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken;
  const hash=createHash("sha256").update(token).digest("hex");
  const input={operationId:randomUUID(),coachId:source.coach.id,areaId:source.area.id,
    startsAt:source.session.startsAt.toISOString(),endsAt:source.session.endsAt.toISOString()};
  try{await fixture.admin.$transaction(async tx=>{
    await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${hash})`;
    await run(tx,input);throw rollback;
  });throw new Error("Expected fixture rollback.");}catch(error){if(error!==rollback) throw error;}
}
describe("one atomic coach and area availability action",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it("edits both window versions together and replays the original pair receipt",async()=>{
    await scoped(async(tx,input)=>{
      const pair=await createSchedulingAvailabilityPair(tx,input);
      const edit={...input,operationId:randomUUID(),coachWindowId:pair.record.coach.id,areaWindowId:pair.record.area.id,
        coachVersion:pair.record.coach.version,areaVersion:pair.record.area.version,
        startsAt:new Date(Date.parse(input.startsAt)-60_000).toISOString(),endsAt:new Date(Date.parse(input.endsAt)+60_000).toISOString()};
      const result=await updateSchedulingAvailabilityPair(tx,edit);
      expect(result.record.coach.version).toBe(edit.coachVersion+1);expect(result.record.area.version).toBe(edit.areaVersion+1);
      expect(await updateSchedulingAvailabilityPair(tx,edit)).toEqual(result);
      await expect(updateSchedulingAvailabilityPair(tx,{...edit,operationId:randomUUID()})).rejects.toMatchObject({code:"SCHEDULE_CONFLICT"});
      expect(await tx.schedulingAvailability.count()).toBe(2);
    });
  });
  it("refuses ambiguous shared coach windows without editing either resource",async()=>{
    await scoped(async(tx,input)=>{
      const pair=await createSchedulingAvailabilityPair(tx,input);
      const other=await tx.trainingArea.create({data:{displayName:"Synthetic shared area",createdById:fixture.actor.id}});
      await createSchedulingAvailabilityPair(tx,{...input,operationId:randomUUID(),areaId:other.id});
      await expect(updateSchedulingAvailabilityPair(tx,{...input,operationId:randomUUID(),coachWindowId:pair.record.coach.id,areaWindowId:pair.record.area.id,
       coachVersion:1,areaVersion:1,endsAt:new Date(Date.parse(input.endsAt)+60_000).toISOString()})).rejects.toMatchObject({code:"SCHEDULE_CONFLICT"});
      expect((await tx.schedulingAvailability.findUniqueOrThrow({where:{id:pair.record.coach.id}})).version).toBe(1);
    });
  });
  it("saves both same-time windows, recovers and replays the original receipt without duplicates",async()=>{
    await scoped(async(tx,input)=>{
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const receipt=await createSchedulingAvailabilityPair(tx,input);
      await tx.$executeRaw`RESET ROLE`;
      expect(receipt).toMatchObject({operationId:input.operationId,kind:"availability-pair",record:{
        coach:{coachId:input.coachId,areaId:null,startsAt:input.startsAt,endsAt:input.endsAt},
        area:{areaId:input.areaId,coachId:null,startsAt:input.startsAt,endsAt:input.endsAt}}});
      expect(await createSchedulingAvailabilityPair(tx,input)).toEqual(receipt);
      expect(await getSchedulingOperation(tx,input.operationId)).toEqual({found:true,receipt});
      expect(await tx.schedulingAvailability.count()).toBe(2);
      const before=await tx.schedulingOperation.count();
      expect(await createSchedulingAvailabilityPair(tx,{...input,operationId:randomUUID()})).toMatchObject({record:receipt.record});
      expect(await tx.schedulingAvailability.count()).toBe(2);expect(await tx.schedulingOperation.count()).toBe(before+1);
      expect(verifyAuditChain(await tx.auditLog.findMany({orderBy:{timestamp:"asc"}})).valid).toBe(true);
    });
  });
  it("reuses an exact coach window when adding another area for the same interval",async()=>{
    await scoped(async(tx,input)=>{
      const first=await createSchedulingAvailabilityPair(tx,input);
      const area=await tx.trainingArea.create({data:{displayName:"Synthetic second area",createdById:fixture.actor.id}});
      const second=await createSchedulingAvailabilityPair(tx,{...input,operationId:randomUUID(),areaId:area.id});
      expect(second.record.coach).toEqual(first.record.coach);expect(second.record.area.areaId).toBe(area.id);
      expect(await tx.schedulingAvailability.count()).toBe(3);
    });
  });
  it("rolls back the coach window and child operation when area insertion fails",async()=>{
    await scoped(async(tx,input)=>{
      await tx.$executeRawUnsafe(`CREATE FUNCTION public.oak_test_pair_area_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic area insert refused' USING ERRCODE='23514'; END $$`);
      await tx.$executeRawUnsafe(`CREATE TRIGGER oak_test_pair_area_failure BEFORE INSERT ON public.scheduling_availability FOR EACH ROW WHEN (NEW."areaId" IS NOT NULL) EXECUTE FUNCTION public.oak_test_pair_area_failure()`);
      const before=await tx.schedulingOperation.count();
      await tx.$executeRawUnsafe('SAVEPOINT pair_failure_review');
      await expect(createSchedulingAvailabilityPair(tx,input)).rejects.toMatchObject({code:"SCHEDULE_CONFLICT"});
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT pair_failure_review');
      expect(await tx.schedulingAvailability.count()).toBe(0);expect(await tx.schedulingOperation.count()).toBe(before);
    });
  });
  it("rejects changed original payload, missing resources and Student authority",async()=>{
    await scoped(async(tx,input)=>{
      await createSchedulingAvailabilityPair(tx,input);
      await expect(createSchedulingAvailabilityPair(tx,{...input,endsAt:new Date(Date.parse(input.endsAt)+60_000).toISOString()})).rejects.toMatchObject({code:"SCHEDULE_CONFLICT"});
      await expect(createSchedulingAvailabilityPair(tx,{...input,operationId:randomUUID(),areaId:randomUUID()})).rejects.toMatchObject({code:"SCHEDULE_CONFLICT"});
      expect(await tx.schedulingAvailability.count()).toBe(2);
    });
    await expect(fixture.asUser(fixture.alice.id,tx=>createSchedulingAvailabilityPair(tx,{operationId:randomUUID(),coachId:randomUUID(),areaId:randomUUID(),
      startsAt:"2026-12-01T01:00:00.000Z",endsAt:"2026-12-01T02:00:00.000Z"}))).rejects.toMatchObject({code:"FORBIDDEN"});
  });
});
