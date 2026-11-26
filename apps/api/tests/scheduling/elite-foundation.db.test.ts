import {createHash,randomUUID} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {renewalFoundationFixture} from "../enrollment/renewal-foundation.helpers.js";
import {schedulingFixture} from "./helpers.js";
import {checkEliteFoundationSecurity} from "../../scripts/helpers/elite-security.js";
import {listOwnSchedule,listOwnScheduleChanges,getNextOwnSession} from "../../src/modules/scheduling/student-schedule.service.js";
import {listAdminTrainingSessions,getAdminSchedulingWorkspace} from "../../src/modules/scheduling/scheduling-admin.service.js";
import {getStudentHome} from "../../src/modules/student-home/student-home.service.js";
import {markAttendance,getAdminAttendanceSession} from "../../src/modules/attendance/attendance.service.js";
import {listOwnAttendance} from "../../src/modules/attendance/student-attendance.service.js";
import {submitAbsenceExplanation} from "../../src/modules/attendance/absence-explanation.service.js";
import {decideAbsenceReview} from "../../src/modules/attendance/absence-review.service.js";
import {listAttendanceNotifications} from "../../src/modules/attendance/attendance-notifications.js";
import {createTrainingDraft,replaceTrainingDraft,publishTrainingSession,reviseTrainingSession,cancelTrainingSession,listSchedulingCandidates} from "../../src/modules/scheduling/scheduling.service.js";
const fixture=createSecurityDatabase();const rollback=new Error("Rollback closed Elite scheduling review");
type ChangeRow={outcome:string;receipt:{targetId:string;version:number;assignmentIds:string[];eventIds:string[];releasedAssignmentIds:string[]}};
type Scope={tx:Prisma.TransactionClient;begins:Date;ends:Date;grantId:string;
  input:Record<string,unknown>;
  revise:(target:string,version:number,payload?:Record<string,unknown>,operation?:string,reason?:string,confirmed?:boolean)=>Promise<ChangeRow>;
  cancel:(target:string,version:number,operation?:string,reason?:string,confirmed?:boolean)=>Promise<ChangeRow>;
  publish:(target:string,version?:number,operation?:string,confirmed?:boolean)=>Promise<{outcome:string;receipt:{targetId:string;version:number;assignmentIds:string[];eventIds:string[]}} >;
  draft:(payload?:Record<string,unknown>,operation?:string,target?:string,version?:number)=>Promise<{outcome:string;receipt:{targetId:string;version:number;assignmentIds:string[]}} >;
  check:(kind:string,start?:Date,end?:Date,program?:string)=>Promise<Record<string,unknown>>;book:(hours:number)=>Promise<void>};
async function scoped(elite:boolean,run:(scope:Scope)=>Promise<void>,expired=false,elapsed=false){
  const hash=createHash("sha256").update((await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken).digest("hex");
  await expect(fixture.admin.$transaction(async tx=>{
    // Only rollback-only tests open the two rollout gates; no private class/offer persists.
    await tx.$executeRaw`ALTER TABLE public.training_offers DROP CONSTRAINT IF EXISTS elite_offer_rollout_closed`;
    await tx.$executeRaw`ALTER TABLE public.group_training_sessions DROP CONSTRAINT IF EXISTS elite_schedule_rollout_closed`;
    const local={...fixture,admin:tx as unknown as typeof fixture.admin};
    const source=await renewalFoundationFixture(local).source(true,expired ? new Date(Date.now()-60*86_400_000) : elapsed ? new Date(Date.now()-7*86_400_000) : new Date(),elite);
    const checkout=await tx.enrollmentCheckout.findUniqueOrThrow({where:{id:source.checkoutId}});
    await tx.studentProfile.create({data:{applicationId:checkout.applicationId,firstName:"Synthetic",surname:"Private Student",gender:"female",dateOfBirth:new Date("2000-01-01"),ageAtSubmission:26,
      mobile:"9170000000",houseAndLot:"Synthetic",barangay:"Synthetic",municipality:"Taguig",province:"Metro Manila",validIdType:"school-id"}});
    const band=await tx.schedulingAgeBand.create({data:{id:randomUUID(),code:"AGE_16_PLUS",minAge:16,maxAge:null}});
    const coach=await tx.schedulingCoach.create({data:{id:randomUUID(),displayName:"Synthetic Elite Coach",createdById:fixture.actor.id}});
    const area=await tx.trainingArea.create({data:{id:randomUUID(),displayName:"Synthetic Elite Area",createdById:fixture.actor.id}});
    const begins=new Date(Date.now()+(elapsed ? -3*3_600_000 : 86_400_000));
    if(!elapsed){begins.setUTCHours(1,0,0,0);while([0,6].includes(begins.getUTCDay()))begins.setUTCDate(begins.getUTCDate()+1);}
    const ends=new Date(begins.getTime()+75*60_000);
    await tx.schedulingAvailability.createMany({data:[
      {coachId:coach.id,startsAt:begins,endsAt:new Date(ends.getTime()+3_600_000),createdById:fixture.actor.id},
      {areaId:area.id,startsAt:begins,endsAt:new Date(ends.getTime()+3_600_000),createdById:fixture.actor.id},
    ]});
    await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${hash})`;
    async function check(kind:string,start=begins,end=ends,program="mixed"){
      await tx.$executeRaw`SET LOCAL ROLE oak_scheduling_owner`;
      const rows=await tx.$queryRaw<Array<{value:Record<string,unknown>}>>`SELECT public.oak_schedule_typed_candidate(${fixture.alice.id}::uuid,${start},${end},${band.id}::uuid,'EXPERIENCED'::public."RegistrationStudentType",${program},NULL,clock_timestamp(),${kind}) AS value`;
      await tx.$executeRaw`RESET ROLE`;return rows[0]!.value;
    }
    async function book(hours:number){
      const startsAt=new Date(begins.getTime()+hours*3_600_000);
      const session=await tx.groupTrainingSession.create({data:{id:randomUUID(),classType:elite ? "ELITE" : "GROUP",capacity:elite ? 1 : 10,ageBandId:band.id,ageBandVersion:1,
        coachId:coach.id,areaId:area.id,studentType:"EXPERIENCED",program:"mixed",startsAt,endsAt:new Date(startsAt.getTime()+60*60_000),state:"PUBLISHED",publishedAt:new Date(),
        displaySnapshot:{coachName:coach.displayName,areaName:area.displayName},createdById:fixture.actor.id,updatedById:fixture.actor.id}});
      await tx.sessionAssignment.create({data:{id:randomUUID(),sessionId:session.id,studentId:fixture.alice.id,entitlementId:source.grantId,
        eligibilitySnapshot:{syntheticFixture:true,age:26,bandVersion:1},publishedAt:new Date(),createdById:fixture.actor.id}});
    }
    async function draft(payload:Record<string,unknown>={},operation:string=randomUUID(),target?:string,version?:number){
      const input={startsAt:begins.toISOString(),ageBandId:band.id,coachId:coach.id,areaId:area.id,
        studentType:"experienced",program:"mixed",capacity:1,studentIds:[fixture.alice.id],...payload};
      await tx.$executeRaw`SET LOCAL ROLE oak_scheduling_owner`;
      const rows=await tx.$queryRaw<Array<{outcome:string;receipt:{targetId:string;version:number;assignmentIds:string[]}}>>`
        SELECT * FROM public.oak_schedule_elite_draft(${operation}::uuid,${target??null}::uuid,${version??null}::integer,${JSON.stringify(input)}::jsonb)`;
      await tx.$executeRaw`RESET ROLE`;return rows[0]!;
    }
    async function publish(target:string,version=1,operation:string=randomUUID(),confirmed=true){
      await tx.$executeRaw`SET LOCAL ROLE oak_scheduling_owner`;
      const rows=await tx.$queryRaw<Array<{outcome:string;receipt:{targetId:string;version:number;assignmentIds:string[];eventIds:string[]}}>>`
        SELECT * FROM public.oak_schedule_elite_publish(${target}::uuid,${operation}::uuid,${version}::integer,${confirmed}::boolean)`;
      await tx.$executeRaw`RESET ROLE`;return rows[0]!;
    }
    async function revise(target:string,version:number,payload:Record<string,unknown>={},operation:string=randomUUID(),reason="Synthetic private change",confirmed=true){
      const input={startsAt:begins.toISOString(),ageBandId:band.id,coachId:coach.id,areaId:area.id,
        studentType:"experienced",program:"mixed",capacity:1,studentIds:[fixture.alice.id],...payload};
      await tx.$executeRaw`SET LOCAL ROLE oak_scheduling_owner`;
      const rows=await tx.$queryRaw<ChangeRow[]>`SELECT * FROM public.oak_schedule_elite_revise(
        ${operation}::uuid,${target}::uuid,${version}::integer,${JSON.stringify(input)}::jsonb,${reason}::text,${confirmed}::boolean)`;
      await tx.$executeRaw`RESET ROLE`;return rows[0]!;
    }
    async function cancel(target:string,version:number,operation:string=randomUUID(),reason="Synthetic private cancellation",confirmed=true){
      await tx.$executeRaw`SET LOCAL ROLE oak_scheduling_owner`;
      const rows=await tx.$queryRaw<ChangeRow[]>`SELECT * FROM public.oak_schedule_elite_cancel(
        ${target}::uuid,${operation}::uuid,${version}::integer,${reason}::text,${confirmed}::boolean)`;
      await tx.$executeRaw`RESET ROLE`;return rows[0]!;
    }
    const input={operationId:randomUUID(),classType:"ELITE",startsAt:begins.toISOString(),ageBandId:band.id,coachId:coach.id,areaId:area.id,
      studentType:"experienced",program:"mixed",capacity:1,studentIds:[fixture.alice.id]};
    await run({tx,begins,ends,grantId:source.grantId,input,check,book,draft,publish,revise,cancel});throw rollback;
  })).rejects.toBe(rollback);
}
async function occupiedInterval(tx:Prisma.TransactionClient,input:Record<string,unknown>,kind:"trial"|"evaluation",start:Date,end:Date):Promise<string>{
  const id=randomUUID();
  if(kind==="trial") await tx.$executeRaw`INSERT INTO public.trial_slots(id,starts_at,ends_at,capacity,active) VALUES(${id}::uuid,${start},${end},10,true)`;
  else await tx.$executeRaw`INSERT INTO public.module_3_sessions(id,age_band_id,age_band_version,coach_id,area_id,starts_at,ends_at,capacity,display_snapshot,created_by,updated_by)
    VALUES(${id}::uuid,${input.ageBandId}::uuid,1,${input.coachId}::uuid,${input.areaId}::uuid,${start},${end},10,
      ${JSON.stringify({coachName:"Synthetic Elite Coach",areaName:"Synthetic Elite Area"})}::jsonb,${fixture.actor.id}::uuid,${fixture.actor.id}::uuid)`;
  return id;
}
async function rejectBookingOverlap(tx:Prisma.TransactionClient,work:()=>Promise<unknown>){
  // SQLSTATE23P01 aborts a transaction; restore only this probe before testing the reciprocal direction.
  await tx.$executeRaw`SAVEPOINT elite_overlap_probe`;
  await expect(work()).rejects.toMatchObject({meta:{code:"23P01"}});
  await tx.$executeRaw`ROLLBACK TO SAVEPOINT elite_overlap_probe`;
}

describe("Elite session ledger and typed paid eligibility",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it("keeps typed eligibility internal and honors a restored scheduling gate",async()=>{
    await checkEliteFoundationSecurity(fixture.runtime);
    await expect(fixture.asUser(fixture.actor.id,tx=>tx.$queryRaw`SELECT * FROM public.oak_schedule_elite_draft(${randomUUID()}::uuid,NULL,NULL,'{}'::jsonb)`)).rejects.toThrow();
    await expect(fixture.asUser(fixture.actor.id,tx=>tx.$queryRaw`SELECT * FROM public.oak_schedule_elite_publish(${randomUUID()}::uuid,${randomUUID()}::uuid,1,true)`)).rejects.toThrow();
    await expect(fixture.asUser(fixture.actor.id,tx=>tx.$queryRaw`SELECT * FROM public.oak_schedule_elite_revise(${randomUUID()}::uuid,${randomUUID()}::uuid,1,'{}'::jsonb,'Synthetic',true)`)).rejects.toThrow();
    await expect(fixture.asUser(fixture.actor.id,tx=>tx.$queryRaw`SELECT * FROM public.oak_schedule_elite_cancel(${randomUUID()}::uuid,${randomUUID()}::uuid,1,'Synthetic',true)`)).rejects.toThrow();
    await expect(fixture.asUser(fixture.actor.id,tx=>tx.$queryRaw`SELECT public.oak_schedule_typed_candidate(${fixture.alice.id}::uuid,clock_timestamp(),clock_timestamp()+interval '1 hour',${randomUUID()}::uuid,'EXPERIENCED'::public."RegistrationStudentType",'mixed',NULL,clock_timestamp(),'ELITE')`)).rejects.toThrow();
    const seed=await schedulingFixture(fixture);expect(seed.session.classType).toBe("GROUP");
    await expect(fixture.admin.$transaction(async tx=>{
      await tx.$executeRaw`ALTER TABLE public.group_training_sessions ADD CONSTRAINT elite_schedule_rollout_closed CHECK("classType"='GROUP')`;
      const day=new Date(seed.session.startsAt.getTime()+8*3_600_000).toISOString().slice(0,10);
      const token=(await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken;
      const hash=createHash("sha256").update(token).digest("hex");
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${hash})`;
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      expect((await getAdminSchedulingWorkspace(tx,{from:day,to:day,limit:20})).eliteSchedulingAvailable).toBe(false);
      await expect(createTrainingDraft(tx,{operationId:randomUUID(),classType:"ELITE",capacity:1,studentType:"experienced",program:"mixed",
        startsAt:new Date(Date.now()+86_400_000).toISOString(),coachId:seed.coach.id,areaId:seed.area.id,ageBandId:seed.band.id,studentIds:[]})).rejects.toMatchObject({code:"SCHEDULE_INELIGIBLE"});
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it("saves and replaces a private draft without deductions or duplicate replay effects",async()=>{
    await scoped(true,async({tx,draft,begins,grantId})=>{
      const operation=randomUUID();const first=await draft({},operation);expect(first.outcome).toBe("OK");
      expect(await draft({endsAt:new Date(begins.getTime()+3_600_000).toISOString()},operation)).toEqual(first);
      const saved=await tx.groupTrainingSession.findUniqueOrThrow({where:{id:first.receipt.targetId}});
      expect(saved).toMatchObject({classType:"ELITE",capacity:1,state:"DRAFT"});
      expect(saved.endsAt.getTime()-saved.startsAt.getTime()).toBe(3_600_000);
      expect(await draft({capacity:2},operation)).toMatchObject({outcome:"INVALID"});
      expect(await draft({endsAt:new Date(begins.getTime()+75*60_000).toISOString()},randomUUID(),saved.id,1)).toMatchObject({outcome:"OK",receipt:{version:2,assignmentIds:first.receipt.assignmentIds}});
      expect(await draft({},randomUUID(),saved.id,1)).toMatchObject({outcome:"CONFLICT"});
      expect(await tx.sessionAssignment.count({where:{sessionId:saved.id}})).toBe(1);
      expect((await tx.packageEntitlement.findUniqueOrThrow({where:{id:grantId}})).usedSessions).toBe(0);
    });
  });
  it("refuses Group entitlements and oversized or wrongly classified private rosters",async()=>{
    await scoped(false,async({draft})=>{expect(await draft()).toMatchObject({outcome:"INELIGIBLE"});});
    await scoped(true,async({draft})=>{
      expect(await draft({studentType:"newly-white-belt"})).toMatchObject({outcome:"INVALID"});
      expect(await draft({studentIds:[fixture.alice.id,fixture.bob.id]})).toMatchObject({outcome:"CAPACITY"});
    });
  });
  it("publishes exactly one private assignment and immutable own event, with identical replay",async()=>{
    await scoped(true,async({tx,draft,publish,grantId})=>{
      const saved=await draft();const id=saved.receipt.targetId;const operation=randomUUID();
      const result=await publish(id,1,operation);
      expect(result).toMatchObject({outcome:"OK",receipt:{targetId:id,version:2,assignmentIds:saved.receipt.assignmentIds}});
      expect(result.receipt.eventIds).toHaveLength(1);
      expect(await publish(id,1,operation)).toEqual(result);
      expect(await publish(id,1)).toMatchObject({outcome:"CONFLICT"});
      const events=await tx.scheduleRecipientEvent.findMany({where:{sessionId:id}});
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({recipientId:fixture.alice.id,kind:"ASSIGNED",
        afterSnapshot:{trainingKind:"experienced-elite",status:"Published",assignmentId:saved.receipt.assignmentIds[0]}});
      expect((await tx.groupTrainingSession.findUniqueOrThrow({where:{id}})).state).toBe("PUBLISHED");
      expect((await tx.packageEntitlement.findUniqueOrThrow({where:{id:grantId}})).usedSessions).toBe(0);
      expect(await tx.scheduleRevision.count({where:{sessionId:id}})).toBe(2);
    });
  });
  it("refuses unconfirmed or empty publication and rechecks resource availability before changing state",async()=>{
    await scoped(true,async({tx,draft,publish})=>{
      const empty=await draft({studentIds:[]});expect(empty.outcome).toBe("OK");
      expect(await publish(empty.receipt.targetId)).toMatchObject({outcome:"INELIGIBLE"});
      const saved=await draft({},randomUUID(),empty.receipt.targetId,1);expect(saved.outcome).toBe("OK");
      expect(await publish(saved.receipt.targetId,2,randomUUID(),false)).toMatchObject({outcome:"INVALID"});
      await tx.schedulingAvailability.deleteMany();
      expect(await publish(saved.receipt.targetId,2)).toMatchObject({outcome:"INELIGIBLE"});
      expect((await tx.groupTrainingSession.findUniqueOrThrow({where:{id:saved.receipt.targetId}})).state).toBe("DRAFT");
      expect(await tx.scheduleRecipientEvent.count({where:{sessionId:saved.receipt.targetId}})).toBe(0);
    });
  });
  it("rechecks Student activation at publication without changing the saved draft or balance",async()=>{
    await scoped(true,async({tx,draft,publish,grantId})=>{
      const saved=await draft();expect(saved.outcome).toBe("OK");
      await tx.user.update({where:{id:fixture.alice.id},data:{status:"SUSPENDED"}});
      expect(await publish(saved.receipt.targetId)).toMatchObject({outcome:"INELIGIBLE"});
      expect((await tx.groupTrainingSession.findUniqueOrThrow({where:{id:saved.receipt.targetId}})).state).toBe("DRAFT");
      expect(await tx.scheduleRecipientEvent.count({where:{sessionId:saved.receipt.targetId}})).toBe(0);
      expect((await tx.packageEntitlement.findUniqueOrThrow({where:{id:grantId}})).usedSessions).toBe(0);
    });
  });
  it("reschedules and cancels private bookings with immutable own history and replay-safe released seats",async()=>{
    await scoped(true,async({tx,draft,publish,revise,cancel,begins,grantId})=>{
      const saved=await draft();const id=saved.receipt.targetId;expect((await publish(id)).outcome).toBe("OK");
      const payload={startsAt:new Date(begins.getTime()+30*60_000).toISOString()};const operation=randomUUID();
      const changed=await revise(id,2,payload,operation);expect(changed).toMatchObject({outcome:"OK",receipt:{version:3}});
      expect(changed.receipt.eventIds).toHaveLength(1);expect(changed.receipt.releasedAssignmentIds).toEqual([]);
      expect(await revise(id,2,payload,operation)).toEqual(changed);
      expect(await revise(id,2,payload)).toMatchObject({outcome:"CONFLICT"});
      const cancellation=randomUUID();const stopped=await cancel(id,3,cancellation);
      expect(stopped).toMatchObject({outcome:"OK",receipt:{version:4,assignmentIds:[],releasedAssignmentIds:saved.receipt.assignmentIds}});
      expect(stopped.receipt.eventIds).toHaveLength(1);expect(await cancel(id,3,cancellation)).toEqual(stopped);
      expect(await cancel(id,4)).toMatchObject({outcome:"CONFLICT"});
      expect(await revise(id,4,payload)).toMatchObject({outcome:"CONFLICT"});
      const events=await tx.scheduleRecipientEvent.findMany({where:{sessionId:id}});
      expect(events).toHaveLength(3);
      expect(events.find(event=>event.kind==="CHANGED")).toMatchObject({recipientId:fixture.alice.id,
        beforeSnapshot:{trainingKind:"experienced-elite",startsAt:begins.toISOString()},
        afterSnapshot:{trainingKind:"experienced-elite",startsAt:payload.startsAt}});
      expect(events.find(event=>event.kind==="CANCELLED")).toMatchObject({recipientId:fixture.alice.id,
        afterSnapshot:{trainingKind:"experienced-elite",status:"Cancelled",startsAt:payload.startsAt}});
      expect((await tx.sessionAssignment.findUniqueOrThrow({where:{id:saved.receipt.assignmentIds[0]!}})).state).toBe("RELEASED");
      expect((await tx.packageEntitlement.findUniqueOrThrow({where:{id:grantId}})).usedSessions).toBe(0);
      expect(await tx.scheduleRevision.count({where:{sessionId:id}})).toBe(4);
      expect((await draft()).outcome).toBe("OK");
    });
  });
  it("cancels an unpublished private draft silently and rejects unconfirmed or reasonless changes",async()=>{
    await scoped(true,async({tx,draft,cancel,revise,publish})=>{
      const saved=await draft();const id=saved.receipt.targetId;
      expect(await cancel(id,1,randomUUID(),"",true)).toMatchObject({outcome:"INVALID"});
      expect(await cancel(id,1,randomUUID(),"Synthetic",false)).toMatchObject({outcome:"INVALID"});
      const stopped=await cancel(id,1);expect(stopped.outcome).toBe("OK");expect(stopped.receipt.eventIds).toEqual([]);
      expect(await publish(id,2)).toMatchObject({outcome:"CONFLICT"});
      expect(await revise(id,2,{},randomUUID(),"",true)).toMatchObject({outcome:"INVALID"});
      expect(await tx.scheduleRecipientEvent.count({where:{sessionId:id}})).toBe(0);
    });
  });
  it("rejects a private revision without a full eligible roster and preserves the published version",async()=>{
    await scoped(true,async({tx,draft,publish,revise})=>{
      const saved=await draft();const id=saved.receipt.targetId;await publish(id);
      expect(await revise(id,2,{studentIds:[]})).toMatchObject({outcome:"INELIGIBLE"});
      expect(await revise(id,2,{studentIds:[fixture.alice.id,fixture.bob.id]})).toMatchObject({outcome:"CAPACITY"});
      expect(await revise(id,2,{capacity:10})).toMatchObject({outcome:"INVALID"});
      expect(await revise(id,2,{program:"poomsae"})).toMatchObject({outcome:"INELIGIBLE"});
      expect((await tx.groupTrainingSession.findUniqueOrThrow({where:{id}})).version).toBe(2);
      expect(await tx.scheduleRecipientEvent.count({where:{sessionId:id}})).toBe(1);
    });
  });
  it("projects private sessions and immutable changes under own-row RLS without exposing another Student's records",async()=>{
    const hash=async(user:string)=>createHash("sha256").update((await createSession(user,{},fixture.runtime)).sessionToken).digest("hex");
    const aliceHash=await hash(fixture.alice.id);const bobHash=await hash(fixture.bob.id);
    await scoped(true,async({tx,draft,publish,revise,begins})=>{
      const saved=await draft();const id=saved.receipt.targetId;await publish(id);
      const day=begins.toISOString().slice(0,10);const range={from:day,to:day,limit:20};
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const admin=await listAdminTrainingSessions(tx,range);
      expect(admin.items.find(item=>item.id===id)).toMatchObject({trainingKind:"experienced-elite",capacity:1});
      await tx.$executeRaw`RESET ROLE`;
      await revise(id,2,{endsAt:new Date(begins.getTime()+75*60_000).toISOString()});
      await tx.$queryRaw`SELECT id FROM public.oak_set_session_context(${aliceHash})`;
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      expect((await getNextOwnSession(tx,new Date()))?.trainingKind).toBe("experienced-elite");
      const own=await listOwnSchedule(tx,range);expect(own.items).toHaveLength(1);
      expect(own.items[0]).toMatchObject({id,trainingKind:"experienced-elite",program:"mixed"});
      expect(own.items[0]).not.toHaveProperty("roster");expect(own.items[0]).not.toHaveProperty("entitlementId");
      const home=await getStudentHome(tx,{...fixture.alice,email:"synthetic-home@example.test",role:"STUDENT",status:"ACTIVE"});
      expect(home.trainingPackage).toMatchObject({availability:"recorded",value:{offerCode:"EXPERIENCED_ELITE_NO_UNIFORM",classMinutes:60}});
      expect(home.nextSession).toMatchObject({availability:"recorded",value:{id,trainingKind:"experienced-elite"}});
      const history=await listOwnScheduleChanges(tx,{limit:20});expect(history.items).toHaveLength(2);
      expect(history.items.every(item=>item.after.trainingKind==="experienced-elite")).toBe(true);
      await tx.$executeRaw`RESET ROLE`;
      await tx.$queryRaw`SELECT id FROM public.oak_set_session_context(${bobHash})`;
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      expect((await listOwnSchedule(tx,range)).items).toEqual([]);
      expect((await listOwnScheduleChanges(tx,{limit:20})).items).toEqual([]);
      expect(await getNextOwnSession(tx,new Date())).toBeNull();
      await tx.$executeRaw`RESET ROLE`;
    });
  });
  it("uses the existing private assignment ledger for once-only attendance, corrections and reset",async()=>{
    const aliceHash=createHash("sha256").update((await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken).digest("hex");
    await scoped(true,async({tx,book,begins,grantId})=>{
      // An elapsed structural booking avoids inventing a clock override on the future-only writer.
      await book(0);const session=await tx.groupTrainingSession.findFirstOrThrow();
      const assignment=await tx.sessionAssignment.findFirstOrThrow({where:{sessionId:session.id}});
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      expect((await getAdminAttendanceSession(tx,session.id)).session).toMatchObject({trainingKind:"experienced-elite",counts:{total:1}});
      const input={operationId:randomUUID(),expectedSessionVersion:1,confirmed:true,changes:[{assignmentId:assignment.id,expectedAttendanceVersion:0,mark:"Present"}]};
      const present=await markAttendance(tx,session.id,input);
      expect(present.changes[0]).toMatchObject({debitDelta:1,balance:{usedSessions:1,remainingSessions:9,unconsumedReservations:0}});
      expect(await markAttendance(tx,session.id,input)).toEqual(present);
      const absent=await markAttendance(tx,session.id,{...input,operationId:randomUUID(),changes:[{assignmentId:assignment.id,expectedAttendanceVersion:1,mark:"Absent",correctionReason:"Synthetic correction"}]});
      expect(absent.changes[0]).toMatchObject({debitDelta:0,medicalCreditState:null,balance:{usedSessions:1}});
      const reset=await markAttendance(tx,session.id,{...input,operationId:randomUUID(),changes:[{assignmentId:assignment.id,expectedAttendanceVersion:2,mark:"Unmarked",correctionReason:"Synthetic reset"}]});
      expect(reset.changes[0]).toMatchObject({debitDelta:-1,balance:{usedSessions:0,remainingSessions:10,unconsumedReservations:1}});
      expect(await markAttendance(tx,session.id,input)).toEqual(present);
      await tx.$executeRaw`RESET ROLE`;
      expect((await tx.packageEntitlement.findUniqueOrThrow({where:{id:grantId}})).usedSessions).toBe(0);
      expect(await tx.attendanceRevision.count()).toBe(3);expect(await tx.packageSessionEntry.count()).toBe(3);
      await tx.$queryRaw`SELECT id FROM public.oak_set_session_context(${aliceHash})`;
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const day=new Date(begins.getTime()+8*3_600_000).toISOString().slice(0,10);
      const own=await listOwnAttendance(tx,{from:day,to:day,filter:"all",limit:20});
      expect(own.items).toHaveLength(1);expect(own.items[0]).toMatchObject({trainingKind:"experienced-elite",mark:"Unmarked"});
      expect(own.items[0]).not.toHaveProperty("entitlementId");
      await tx.$executeRaw`RESET ROLE`;
    },false,true);
  });
  it.each(["ApproveMedical","Reject"] as const)("retains private absence review identity and future-only credit rules for %s",async decision=>{
    const tokenHash=async(user:string)=>createHash("sha256").update((await createSession(user,{},fixture.runtime)).sessionToken).digest("hex");
    const aliceHash=await tokenHash(fixture.alice.id);const adminHash=await tokenHash(fixture.actor.id);
    await scoped(true,async({tx,book})=>{
      await book(0);const session=await tx.groupTrainingSession.findFirstOrThrow();
      const assignment=await tx.sessionAssignment.findFirstOrThrow({where:{sessionId:session.id}});
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const mark=await markAttendance(tx,session.id,{operationId:randomUUID(),expectedSessionVersion:1,confirmed:true,
        changes:[{assignmentId:assignment.id,expectedAttendanceVersion:0,mark:"Absent"}]});
      await tx.$executeRaw`RESET ROLE`;
      await tx.$queryRaw`SELECT id FROM public.oak_set_session_context(${aliceHash})`;
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const request=await submitAbsenceExplanation(tx,mark.changes[0]!.attendanceId,{operationId:randomUUID(),expectedAttendanceVersion:1,explanation:"Synthetic private medical explanation"});
      await tx.$executeRaw`RESET ROLE`;
      await tx.$queryRaw`SELECT id FROM public.oak_set_session_context(${adminHash})`;
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const input={operationId:randomUUID(),expectedRequestVersion:1,expectedAttendanceVersion:1,decision,reason:"Synthetic reviewed note",confirmed:true};
      const reviewed=await decideAbsenceReview(tx,request.requestId,input);
      expect(await decideAbsenceReview(tx,request.requestId,input)).toEqual(reviewed);
      await tx.$executeRaw`RESET ROLE`;
      expect(await tx.medicalCarryCredit.count({where:{state:"AVAILABLE"}})).toBe(decision==="ApproveMedical" ? 1 : 0);
      await tx.$queryRaw`SELECT id FROM public.oak_set_session_context(${aliceHash})`;
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const feed=await listAttendanceNotifications(tx,{limit:20});expect(feed.items).toHaveLength(1);
      expect(feed.items[0]).toMatchObject({trainingKind:"experienced-elite",program:"mixed",decision});
      expect(JSON.stringify(feed)).not.toContain("Synthetic private medical explanation");
      const home=await getStudentHome(tx,{...fixture.alice,email:"synthetic-credit@example.test",role:"STUDENT",status:"ACTIVE"});
      expect(home.sessionBalance).toMatchObject({availability:"recorded",value:{used:1,remaining:9}});
      await tx.$executeRaw`RESET ROLE`;
    },false,true);
  });
  it("routes authorized Admin services through private create, candidates, publish, change and cancel with replay",async()=>{
    await scoped(true,async({tx,input,begins})=>{
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const day=begins.toISOString().slice(0,10);
      expect((await getAdminSchedulingWorkspace(tx,{from:day,to:day,limit:20})).eliteSchedulingAvailable).toBe(true);
      const first=await createTrainingDraft(tx,input);expect(first.assignmentIds).toHaveLength(1);
      expect(await createTrainingDraft(tx,input)).toEqual(first);
      const replacement={...input,endsAt:new Date(begins.getTime()+75*60_000).toISOString(),operationId:randomUUID(),expectedVersion:1};
      const saved=await replaceTrainingDraft(tx,first.targetId,replacement);expect(saved.version).toBe(2);
      const candidates=await listSchedulingCandidates(tx,{sessionId:first.targetId,eligibleOnly:"true",limit:20});
      expect(candidates.items).toContainEqual(expect.objectContaining({studentId:fixture.alice.id,eligible:true}));
      const publication={operationId:randomUUID(),expectedVersion:2,confirmed:true};
      const published=await publishTrainingSession(tx,first.targetId,publication);expect(published.eventIds).toHaveLength(1);
      expect(await publishTrainingSession(tx,first.targetId,publication)).toEqual(published);
      const changed=await reviseTrainingSession(tx,first.targetId,{...replacement,operationId:randomUUID(),expectedVersion:3,confirmed:true,reason:"Synthetic API reschedule",endsAt:new Date(begins.getTime()+90*60_000).toISOString()});
      expect(changed).toMatchObject({version:4,status:"Published"});expect(changed.assignmentIds).toHaveLength(1);
      const cancellation={operationId:randomUUID(),expectedVersion:4,confirmed:true,reason:"Synthetic API cancellation"};
      const stopped=await cancelTrainingSession(tx,first.targetId,cancellation);expect(stopped).toMatchObject({version:5,status:"Cancelled",assignmentIds:[]});
      expect(await cancelTrainingSession(tx,first.targetId,cancellation)).toEqual(stopped);
      await tx.$executeRaw`RESET ROLE`;
    });
  });
  it.each(["trial","evaluation"] as const)("enforces reciprocal %s/private conflicts, adjacency and cancellation release",async kind=>{
    await scoped(true,async({tx,input,begins,draft,cancel})=>{
      const end=new Date(begins.getTime()+60*60_000);
      const occupied=await occupiedInterval(tx,input,kind,begins,end);
      await rejectBookingOverlap(tx,()=>draft());
      expect(await tx.groupTrainingSession.count()).toBe(0);
      if(kind==="trial") await tx.$executeRaw`DELETE FROM public.trial_slots WHERE id=${occupied}::uuid`;
      else await tx.$executeRaw`DELETE FROM public.module_3_sessions WHERE id=${occupied}::uuid`;
      const saved=await draft();expect(saved.outcome).toBe("OK");
      await rejectBookingOverlap(tx,()=>occupiedInterval(tx,input,kind,begins,end));
      await occupiedInterval(tx,input,kind,end,new Date(end.getTime()+60*60_000));
      expect((await cancel(saved.receipt.targetId,1)).outcome).toBe("OK");
      await occupiedInterval(tx,input,kind,begins,end);
    });
  });
  it("rechecks Group/private resource conflicts through both Admin APIs while allowing adjacent intervals",async()=>{
    await scoped(true,async({tx,input,begins})=>{
      const local={...fixture,admin:tx as unknown as typeof fixture.admin};
      const source=await renewalFoundationFixture(local).source(true,new Date(),false,fixture.bob.id);
      const checkout=await tx.enrollmentCheckout.findUniqueOrThrow({where:{id:source.checkoutId}});
      await tx.studentProfile.create({data:{applicationId:checkout.applicationId,firstName:"Synthetic",surname:"Group Student",gender:"female",dateOfBirth:new Date("2000-01-01"),ageAtSubmission:26,
        mobile:"9170000001",houseAndLot:"Synthetic",barangay:"Synthetic",municipality:"Taguig",province:"Metro Manila",validIdType:"school-id"}});
      const group={...input,classType:"GROUP",capacity:10,studentIds:[fixture.bob.id],operationId:randomUUID()};
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const held=await createTrainingDraft(tx,group);
      await expect(createTrainingDraft(tx,input)).rejects.toMatchObject({code:"SCHEDULE_CONFLICT"});
      await cancelTrainingSession(tx,held.targetId,{operationId:randomUUID(),expectedVersion:1,confirmed:true,reason:"Synthetic resource release"});
      const privateBooking=await createTrainingDraft(tx,input);expect(privateBooking.assignmentIds).toHaveLength(1);
      await expect(createTrainingDraft(tx,{...group,operationId:randomUUID()})).rejects.toMatchObject({code:"SCHEDULE_CONFLICT"});
      const adjacent=await createTrainingDraft(tx,{...group,operationId:randomUUID(),startsAt:new Date(begins.getTime()+60*60_000).toISOString(),endsAt:new Date(begins.getTime()+120*60_000).toISOString()});
      expect(adjacent.assignmentIds).toHaveLength(1);
      await tx.$executeRaw`RESET ROLE`;
    });
  });
  it("rejects a second private assignment to the same Student even with different free resources",async()=>{
    await scoped(true,async({tx,input,begins})=>{
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      await createTrainingDraft(tx,input);
      await tx.$executeRaw`RESET ROLE`;
      const coach=await tx.schedulingCoach.create({data:{id:randomUUID(),displayName:"Synthetic alternate resource",createdById:fixture.actor.id}});
      const area=await tx.trainingArea.create({data:{id:randomUUID(),displayName:"Synthetic alternate area",createdById:fixture.actor.id}});
      await tx.schedulingAvailability.createMany({data:[{coachId:coach.id,startsAt:begins,endsAt:new Date(begins.getTime()+2*3_600_000),createdById:fixture.actor.id},
        {areaId:area.id,startsAt:begins,endsAt:new Date(begins.getTime()+2*3_600_000),createdById:fixture.actor.id}]});
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      await expect(createTrainingDraft(tx,{...input,operationId:randomUUID(),coachId:coach.id,areaId:area.id})).rejects.toMatchObject({code:"SCHEDULE_INELIGIBLE"});
      await tx.$executeRaw`RESET ROLE`;
      expect(await tx.sessionAssignment.count({where:{studentId:fixture.alice.id,state:"ACTIVE"}})).toBe(1);
    });
  });
  it.each([{classType:"GROUP",capacity:1,studentType:"EXPERIENCED" as const},{classType:"ELITE",capacity:2,studentType:"EXPERIENCED" as const},
    {classType:"ELITE",capacity:1,studentType:"NEW_WHITE_BELT" as const}])("refuses unsupported class/capacity %j",async fields=>{
    const seed=await schedulingFixture(fixture);
    await expect(fixture.admin.$transaction(async tx=>{
      await tx.$executeRaw`ALTER TABLE public.group_training_sessions DROP CONSTRAINT IF EXISTS elite_schedule_rollout_closed`;
      await tx.groupTrainingSession.create({data:{...seed.session,id:randomUUID(),...fields,program:fields.studentType==="EXPERIENCED" ? "mixed" : null,
        displaySnapshot:{coachName:seed.coach.displayName,areaName:seed.area.displayName}}});
    })).rejects.toThrow();
  });
  it.each([false,true])("matches the paid class type and accepts a custom positive interval (paid Elite %s)",async elite=>{
    await scoped(elite,async({tx,check,grantId,begins})=>{
      const before=await tx.packageEntitlement.findUniqueOrThrow({where:{id:grantId}});
      expect(await check(elite ? "ELITE" : "GROUP")).toMatchObject({eligible:true,entitlementId:grantId});
      expect(await check(elite ? "GROUP" : "ELITE")).toMatchObject({eligible:false,reason:"TRAINING_TYPE"});
      expect(await check("UNKNOWN")).toMatchObject({eligible:false});
      expect(await check(elite ? "ELITE" : "GROUP",begins,begins)).toMatchObject({eligible:false,reason:"PAID_VALIDITY"});
      expect(await tx.packageEntitlement.findUniqueOrThrow({where:{id:grantId}})).toEqual(before);
    });
  });
  it("refuses expired paid sources and wrong programs",async()=>{
    await scoped(true,async({check})=>{expect(await check("ELITE")).toMatchObject({eligible:false,reason:"PAID_VALIDITY"});},true);
  });
  it("retains program/preference, overlap and weekly limits without deductions",async()=>{
    await scoped(true,async({tx,check,book,begins,grantId})=>{
      expect(await check("ELITE",undefined,undefined,"poomsae")).toMatchObject({eligible:false,reason:"TRAINING_TYPE"});
      const weekend=new Date(begins);while(weekend.getUTCDay()!==6)weekend.setUTCDate(weekend.getUTCDate()+1);
      expect(await check("ELITE",weekend,new Date(weekend.getTime()+60*60_000))).toMatchObject({eligible:false,reason:"PREFERENCE"});
      await book(0);expect(await check("ELITE")).toMatchObject({eligible:false,reason:"OVERLAP"});
      const held=await tx.groupTrainingSession.findFirstOrThrow();
      await tx.groupTrainingSession.update({where:{id:held.id},data:{state:"CANCELLED",version:2,cancelledAt:new Date(),cancellationReason:"Synthetic release"}});
      await book(2);await book(4);expect(await check("ELITE")).toMatchObject({eligible:false,reason:"WEEKLY_LIMIT"});
      expect((await tx.packageEntitlement.findUniqueOrThrow({where:{id:grantId}})).usedSessions).toBe(0);
    });
  });
  it("counts held private seats against the same package reservation budget",async()=>{
    await scoped(true,async({check,book})=>{for(let i=0;i<10;i++)await book(2+i*2);expect(await check("ELITE")).toMatchObject({eligible:false,reason:"RESERVATION_BUDGET"});});
  });
});
