import {randomUUID} from "node:crypto";
import type {Prisma} from "@prisma/client";
import type {SchedulingDraftReceipt,SchedulingPublicationReceipt} from "@oak/shared";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {renewalFoundationFixture} from "../enrollment/renewal-foundation.helpers.js";
import {createTrainingDraft,publishTrainingSession} from "../../src/modules/scheduling/scheduling.service.js";

const fixture=createSecurityDatabase({concurrency:true});
const admin=<T>(work:(tx:Prisma.TransactionClient)=>Promise<T>)=>fixture.asUser(fixture.actor.id,work);
function operation(){const id=randomUUID();fixture.ownSchedulingRecord("scheduling_operations",id);return id;}
function own(receipt:SchedulingDraftReceipt|SchedulingPublicationReceipt){
  fixture.ownSchedulingRecord("group_training_sessions",receipt.targetId);
  fixture.ownSchedulingRecord("schedule_revisions",receipt.revisionId);
  receipt.assignmentIds.forEach(id=>fixture.ownSchedulingRecord("session_assignments",id));
  if("eventIds" in receipt) receipt.eventIds.forEach(id=>fixture.ownSchedulingRecord("schedule_recipient_events",id));
  return receipt;
}
async function create(input:unknown){return own(await admin(tx=>createTrainingDraft(tx,input)));}

async function setup(){
  const source=await renewalFoundationFixture(fixture).source(true,new Date(),true);
  const checkout=await fixture.admin.enrollmentCheckout.findUniqueOrThrow({where:{id:source.checkoutId}});
  await fixture.admin.studentProfile.create({data:{applicationId:checkout.applicationId,firstName:"Synthetic",surname:"Private Student",
    gender:"female",dateOfBirth:new Date("2000-01-01"),ageAtSubmission:26,mobile:"9170000000",houseAndLot:"Synthetic",
    barangay:"Synthetic",municipality:"Taguig",province:"Metro Manila",validIdType:"school-id"}});
  const bandId=randomUUID();fixture.ownSchedulingRecord("scheduling_age_bands",bandId);
  await fixture.admin.schedulingAgeBand.create({data:{id:bandId,code:"AGE_16_PLUS",minAge:16,maxAge:null}});
  const begins=new Date(Date.now()+86_400_000);begins.setUTCHours(1,0,0,0);
  while([0,6].includes(begins.getUTCDay())) begins.setUTCDate(begins.getUTCDate()+1);
  async function resources(){
    const coachId=randomUUID(),areaId=randomUUID();
    fixture.ownSchedulingRecord("scheduling_coaches",coachId);fixture.ownSchedulingRecord("training_areas",areaId);
    await fixture.admin.schedulingCoach.create({data:{id:coachId,displayName:"Synthetic Private Coach",createdById:fixture.actor.id}});
    await fixture.admin.trainingArea.create({data:{id:areaId,displayName:"Synthetic Private Area",createdById:fixture.actor.id}});
    for(const resource of [{coachId},{areaId}]){
      const id=randomUUID();fixture.ownSchedulingRecord("scheduling_availability",id);
      await fixture.admin.schedulingAvailability.create({data:{id,...resource,startsAt:begins,
        endsAt:new Date(begins.getTime()+3*3_600_000),createdById:fixture.actor.id}});
    }
    return {coachId,areaId};
  }
  const resource=await resources();
  const input={classType:"ELITE",capacity:1,studentType:"experienced",program:"mixed",ageBandId:bandId,...resource,
    startsAt:begins.toISOString(),endsAt:new Date(begins.getTime()+3_600_000).toISOString(),studentIds:[fixture.alice.id]};
  return {input,begins,resources,grantId:source.grantId};
}

describe("restricted concurrent Elite booking and publication",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());

  it("replays concurrent identical draft operations without duplicate assignments or revisions",async()=>{
    const {input,grantId}=await setup();const before=await fixture.admin.packageEntitlement.findUniqueOrThrow({where:{id:grantId}});
    const body={...input,operationId:operation()};
    const receipts=await Promise.all([create(body),create(body)]);
    expect(receipts[0]).toEqual(receipts[1]);
    expect(await fixture.admin.groupTrainingSession.count({where:{classType:"ELITE"}})).toBe(1);
    expect(await fixture.admin.scheduleRevision.count({where:{sessionId:receipts[0]!.targetId}})).toBe(1);
    expect(await fixture.admin.scheduleRecipientEvent.count()).toBe(0);
    expect(await fixture.admin.sessionAssignment.count({where:{studentId:fixture.alice.id,state:"ACTIVE"}})).toBe(1);
    expect(await fixture.admin.packageEntitlement.findUniqueOrThrow({where:{id:grantId}})).toEqual(before);
  });

  it("allows only one concurrent booking of the same resources and interval",async()=>{
    const {input}=await setup();
    const results=await Promise.allSettled([create({...input,operationId:operation()}),create({...input,operationId:operation()})]);
    expect(results.filter(row=>row.status==="fulfilled")).toHaveLength(1);
    expect(results.find(row=>row.status==="rejected")).toMatchObject({reason:{code:"SCHEDULE_CONFLICT"}});
    expect(await fixture.admin.groupTrainingSession.count({where:{classType:"ELITE"}})).toBe(1);
    expect(await fixture.admin.sessionAssignment.count({where:{studentId:fixture.alice.id,state:"ACTIVE"}})).toBe(1);
  });

  it("blocks concurrent Student overlap despite separate available coaches and areas",async()=>{
    const {input,resources}=await setup();const alternate=await resources();
    const results=await Promise.allSettled([create({...input,operationId:operation()}),create({...input,...alternate,operationId:operation()})]);
    expect(results.filter(row=>row.status==="fulfilled")).toHaveLength(1);
    expect(results.find(row=>row.status==="rejected")).toMatchObject({reason:{code:"SCHEDULE_INELIGIBLE"}});
    expect(await fixture.admin.sessionAssignment.count({where:{studentId:fixture.alice.id,state:"ACTIVE"}})).toBe(1);
  });

  it("accepts two adjacent concurrent private sessions within the paid weekly limit",async()=>{
    const {input,begins,grantId}=await setup();const before=await fixture.admin.packageEntitlement.findUniqueOrThrow({where:{id:grantId}});
    const receipts=await Promise.all([create({...input,operationId:operation()}),create({...input,operationId:operation(),
      startsAt:input.endsAt,endsAt:new Date(begins.getTime()+2*3_600_000).toISOString()})]);
    expect(new Set(receipts.map(row=>row.targetId)).size).toBe(2);
    expect(await fixture.admin.sessionAssignment.count({where:{studentId:fixture.alice.id,state:"ACTIVE"}})).toBe(2);
    expect(await fixture.admin.packageEntitlement.findUniqueOrThrow({where:{id:grantId}})).toEqual(before);
  });

  it.each([true,false])("publishes once under concurrent requests (same operation: %s)",async sameOperation=>{
    const {input}=await setup();const draft=await create({...input,operationId:operation()});const first=operation();
    const publish=async(op:string)=>own(await admin(tx=>publishTrainingSession(tx,draft.targetId,{operationId:op,expectedVersion:1,confirmed:true})));
    const results=await Promise.allSettled([publish(first),publish(sameOperation ? first : operation())]);
    if(sameOperation){
      expect(results.every(row=>row.status==="fulfilled")).toBe(true);
      expect(results[0]).toEqual(results[1]);
    }else{
      expect(results.filter(row=>row.status==="fulfilled")).toHaveLength(1);
      expect(results.find(row=>row.status==="rejected")).toMatchObject({reason:{code:"SCHEDULE_CONFLICT"}});
    }
    expect(await fixture.admin.groupTrainingSession.findUniqueOrThrow({where:{id:draft.targetId}})).toMatchObject({state:"PUBLISHED",version:2});
    expect(await fixture.admin.scheduleRecipientEvent.count({where:{sessionId:draft.targetId}})).toBe(1);
    expect(await fixture.admin.sessionAssignment.count({where:{sessionId:draft.targetId,state:"ACTIVE"}})).toBe(1);
  });
});
