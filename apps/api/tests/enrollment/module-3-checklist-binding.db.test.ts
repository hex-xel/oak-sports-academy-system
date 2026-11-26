import {createHash,randomUUID} from "node:crypto";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {schedulingFixture} from "../scheduling/helpers.js";
import {createSession} from "../../src/modules/auth/session.service.js";
const fixture=createSecurityDatabase();
describe("private Module 3 appointment checklist source",()=>{
 beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
 it("keeps evidence and booking helper unavailable to runtime callers",async()=>{
  const [acl]=await fixture.runtime.$queryRaw<Array<{read:boolean;write:boolean;execute:boolean;rls:boolean}>>`
   SELECT has_table_privilege(current_user,'public.module_checklist_appointments','SELECT') AS read,
    has_table_privilege(current_user,'public.module_checklist_appointments','INSERT,UPDATE,DELETE,TRUNCATE') AS write,
    has_function_privilege(current_user,'public.oak_module_checklist_appointment(uuid,uuid,integer)','EXECUTE') AS execute,
    (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='public.module_checklist_appointments'::regclass) AS rls`;
  expect(acl).toEqual({read:false,write:false,execute:false,rls:true});
 });
 it("freezes only an elapsed published own membership with the exact booking version",async()=>{
  const seed=await schedulingFixture(fixture),appointment=randomUUID(),application=randomUUID(),member=randomUUID();
  const token=(await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken;
  const digest=createHash("sha256").update(token).digest("hex"),rollback=new Error("Rollback appointment binding review");
  const before=await fixture.admin.packageEntitlement.findMany({orderBy:{id:"asc"}});
  await expect(fixture.admin.$transaction(async tx=>{
   await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${digest})`;
   await tx.$executeRaw`INSERT INTO public.belt_evaluation_applications(id,enrollment_id,student_id,reviewed_at,reviewed_by)
    VALUES(${application}::uuid,${seed.aliceGrant.enrollmentId}::uuid,${fixture.alice.id}::uuid,clock_timestamp(),${fixture.actor.id}::uuid)`;
   const starts=new Date(Date.now()-3*86400000),ends=new Date(starts.getTime()+3600000);
   // Structural source under rollback only: does not exercise or claim roster publication eligibility.
   await tx.$executeRaw`INSERT INTO public.module_3_sessions(id,age_band_id,age_band_version,coach_id,area_id,starts_at,ends_at,capacity,state,published_at,display_snapshot,created_by,updated_by)
    VALUES(${appointment}::uuid,${seed.band.id}::uuid,1,${seed.coach.id}::uuid,${seed.area.id}::uuid,${starts},${ends},10,'PUBLISHED',${starts},
     ${JSON.stringify({coachName:seed.coach.displayName,areaName:seed.area.displayName})}::jsonb,${fixture.actor.id}::uuid,${fixture.actor.id}::uuid)`;
   await tx.$executeRaw`INSERT INTO public.module_3_session_members(id,session_id,application_id,student_id,enrollment_id)
    VALUES(${member}::uuid,${appointment}::uuid,${application}::uuid,${fixture.alice.id}::uuid,${seed.aliceGrant.enrollmentId}::uuid)`;
   const read=async(student=fixture.alice.id,version=1)=>{
    const [row]=await tx.$queryRaw<Array<{value:Record<string,unknown>|null}>>`SELECT public.oak_module_checklist_appointment(${student}::uuid,${appointment}::uuid,${version}::integer) AS value`;
    return row!.value;
   };
   expect(await read()).toMatchObject({memberId:member,appointmentId:appointment,studentId:fixture.alice.id,appointmentVersion:1,memberVersion:1});
   expect(await read(fixture.bob.id)).toBeNull();expect(await read(fixture.alice.id,2)).toBeNull();
   await tx.$executeRaw`UPDATE public.module_3_sessions SET state='DRAFT',published_at=NULL WHERE id=${appointment}::uuid`;
   expect(await read()).toBeNull();
   const future=new Date(Date.now()+86400000),futureEnd=new Date(future.getTime()+3600000);
   await tx.$executeRaw`UPDATE public.module_3_sessions SET state='PUBLISHED',published_at=${starts},starts_at=${future},ends_at=${futureEnd} WHERE id=${appointment}::uuid`;
   expect(await read()).toBeNull();
   await tx.$executeRaw`UPDATE public.module_3_sessions SET starts_at=${starts},ends_at=${ends} WHERE id=${appointment}::uuid`;
   const attempt=randomUUID();
   await tx.$executeRaw`INSERT INTO public.module_checklist_attempts(id,"studentId","actorId",module,attempt,"operationId","requestHash","checklistVersion","checklistSnapshot","demonstratedCriterionIds",result)
    VALUES(${attempt}::uuid,${fixture.alice.id}::uuid,${fixture.actor.id}::uuid,3,1,${randomUUID()}::uuid,${"a".repeat(64)},'synthetic-binding-test','[{"id":"questions","label":"Questions"}]'::jsonb,'[]'::jsonb,'Needs improvement')`;
   await tx.$executeRaw`INSERT INTO public.module_checklist_appointments("attemptId","studentId","memberId","appointmentId","appointmentVersion","memberVersion","startsAt","endsAt")
    VALUES(${attempt}::uuid,${fixture.alice.id}::uuid,${member}::uuid,${appointment}::uuid,1,1,${starts},${ends})`;
   expect(await read()).toBeNull();
   await tx.$executeRaw`UPDATE public.module_3_sessions SET version=2 WHERE id=${appointment}::uuid`;
   const [evidence]=await tx.$queryRaw<Array<{version:number}>>`SELECT "appointmentVersion" AS version FROM public.module_checklist_appointments WHERE "attemptId"=${attempt}::uuid`;
   expect(evidence?.version).toBe(1);throw rollback;
  })).rejects.toBe(rollback);
  expect(await fixture.admin.packageEntitlement.findMany({orderBy:{id:"asc"}})).toEqual(before);
  expect(await fixture.admin.attendanceRecord.count()).toBe(0);
 });
});
