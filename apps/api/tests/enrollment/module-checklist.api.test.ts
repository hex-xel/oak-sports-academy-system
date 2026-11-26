import {randomUUID} from "node:crypto";
import request from "supertest";
import {afterAll,afterEach,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createApp,type AppRuntime} from "../../src/app.js";
import {prisma} from "../../src/lib/prisma.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {createSecurityDatabase} from "../helpers/db.js";

const fixture=createSecurityDatabase();let server:AppRuntime;
const tokenFor=async(user:string)=>(await createSession(user,{},fixture.runtime)).sessionToken;
const intent=()=>({operationId:randomUUID(),expectedVersion:0,module:1,checklistVersion:"2026-11-21-v1",
  demonstratedCriterionIds:[],result:"Passed",confirmed:true});
describe("module checklist HTTP authorization and intent boundary",()=>{
  beforeAll(()=>fixture.connect());beforeEach(async()=>{await fixture.reset();server=createApp();});
  afterEach(()=>server?.close());afterAll(async()=>{await prisma.$disconnect();await fixture.close();});
  it("protects the appointment-bound Module 3 endpoint and rejects forged or unready sources",async()=>{
    const path=`/api/v1/admin/training/students/${fixture.alice.id}/module-3-results`;
    const value={...intent(),module:3,appointmentId:randomUUID(),appointmentVersion:1};
    const student=await tokenFor(fixture.alice.id),admin=await tokenFor(fixture.actor.id);
    expect((await request(server.app).get(path)).status).toBe(401);
    expect((await request(server.app).get(path).set("Authorization",`Bearer ${student}`)).status).toBe(403);
    const context=await request(server.app).get(path).set("Authorization",`Bearer ${admin}`);
    expect(context.status).toBe(200);expect(context.headers["cache-control"]).toBe("no-store");
    expect(context.body).toMatchObject({studentId:fixture.alice.id,version:0,canRecord:false,appointments:[],hasMore:false});
    expect((await request(server.app).get(`${path}?studentId=${fixture.bob.id}`).set("Authorization",`Bearer ${admin}`)).status).toBe(400);
    expect((await request(server.app).post(path).send(value)).status).toBe(401);
    expect((await request(server.app).post(path).set("Authorization",`Bearer ${student}`).send(value)).status).toBe(403);
    for(const patch of [{appointmentId:undefined},{appointmentVersion:0},{module:1},{studentId:fixture.bob.id},
      {attendanceIds:[]},{promote:true},{result:"Failed"},{demonstratedCriterionIds:["punches"]}]){
      expect((await request(server.app).post(path).set("Authorization",`Bearer ${admin}`).send({...value,...patch})).status).toBe(400);
    }
    expect((await request(server.app).post(`${path}?studentId=${fixture.bob.id}`).set("Authorization",`Bearer ${admin}`).send(value)).status).toBe(400);
    const response=await request(server.app).post(path).set("Authorization",`Bearer ${admin}`).send(value);
    expect(response.status).toBe(409);expect(response.body.code).toBe("ENROLLMENT_CONFLICT");expect(response.headers["cache-control"]).toBe("no-store");
    expect(await fixture.admin.$queryRaw`SELECT count(*)::integer AS n FROM public.module_checklist_attempts`).toEqual([{n:0}]);
  });
  it("refuses new binary-only evaluation decisions and keeps the original SQL writer private",async()=>{
    const admin=await tokenFor(fixture.actor.id);
    const response=await request(server.app).post(`/api/v1/admin/training/students/${fixture.alice.id}/module-3/evaluation`)
      .set("Authorization",`Bearer ${admin}`).send({operationId:randomUUID(),expectedVersion:0,result:"Passed",confirmed:true});
    expect(response.status).toBe(409);expect(response.body.code).toBe("ENROLLMENT_CONFLICT");
    expect(await fixture.runtime.$queryRaw`SELECT has_function_privilege(current_user,
      'public.oak_module_3_write(uuid,uuid,integer,text,uuid,boolean)','EXECUTE') AS allowed`).toEqual([{allowed:false}]);
  });
  it("requires authentication and Admin package permission for saving/recovering",async()=>{
    const student=await tokenFor(fixture.alice.id),path=`/api/v1/admin/training/students/${fixture.alice.id}/module-results`;
    expect((await request(server.app).post(path).send(intent())).status).toBe(401);
    expect((await request(server.app).post(path).set("Authorization",`Bearer ${student}`).send(intent())).status).toBe(403);
    const recovery=`/api/v1/admin/training/module-result-operations/${randomUUID()}`;
    expect((await request(server.app).get(recovery)).status).toBe(401);
    expect((await request(server.app).get(recovery).set("Authorization",`Bearer ${student}`)).status).toBe(403);
  });
  it("rejects injected authority, malformed decisions and unready sources without inserting results",async()=>{
    const admin=await tokenFor(fixture.actor.id),path=`/api/v1/admin/training/students/${fixture.alice.id}/module-results`;
    for(const patch of [{score:100},{studentId:fixture.bob.id},{module:3},{confirmed:false},{result:"Failed"},
      {demonstratedCriterionIds:["punches","punches"]}]){
      expect((await request(server.app).post(path).set("Authorization",`Bearer ${admin}`).send({...intent(),...patch})).status).toBe(400);
    }
    const unready=await request(server.app).post(path).set("Authorization",`Bearer ${admin}`).send(intent());
    expect(unready.status).toBe(409);expect(unready.body.code).toBe("ENROLLMENT_CONFLICT");
    const recovery=await request(server.app).get(`/api/v1/admin/training/module-result-operations/${randomUUID()}`).set("Authorization",`Bearer ${admin}`);
    expect(recovery.status).toBe(200);expect(recovery.body).toEqual({found:false});expect(recovery.headers["cache-control"]).toBe("no-store");
    const [counts]=await fixture.admin.$queryRaw<Array<{attempts:bigint;notifications:bigint}>>`SELECT
      (SELECT count(*) FROM public.module_checklist_attempts) AS attempts,
      (SELECT count(*) FROM public.module_checklist_notifications) AS notifications`;
    expect(counts).toEqual({attempts:0n,notifications:0n});
  });
  it("serves only Student-owned no-store reads and refuses query owner overrides",async()=>{
    const student=await tokenFor(fixture.alice.id),admin=await tokenFor(fixture.actor.id),path="/api/v1/student/training/module-results";
    expect((await request(server.app).get(path)).status).toBe(401);
    expect((await request(server.app).get(path).set("Authorization",`Bearer ${admin}`)).status).toBe(403);
    const response=await request(server.app).get(path).set("Authorization",`Bearer ${student}`);
    expect(response.status).toBe(200);expect(response.body).toMatchObject({studentId:fixture.alice.id,items:[],nextCursor:null});
    expect(response.headers["cache-control"]).toBe("no-store");
    expect((await request(server.app).get(`${path}?studentId=${fixture.bob.id}`).set("Authorization",`Bearer ${student}`)).status).toBe(400);
    const missing=await request(server.app).get(`${path}/${randomUUID()}`).set("Authorization",`Bearer ${student}`);
    expect(missing.status).toBe(200);expect(missing.body.items).toEqual([]);
  });
  it("serves bounded no-store Admin editor hints only with package-management permission",async()=>{
    const path=`/api/v1/admin/training/students/${fixture.alice.id}/module-results`,student=await tokenFor(fixture.alice.id),admin=await tokenFor(fixture.actor.id);
    expect((await request(server.app).get(path)).status).toBe(401);
    expect((await request(server.app).get(path).set("Authorization",`Bearer ${student}`)).status).toBe(403);
    const response=await request(server.app).get(path).set("Authorization",`Bearer ${admin}`);
    expect(response.status).toBe(200);expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toMatchObject({studentId:fixture.alice.id,eligibleStudent:false,items:[],modules:[
      {module:1,version:0,qualifyingPresentSessions:0,canRecord:false},{module:2,version:0,qualifyingPresentSessions:0,canRecord:false}]});
    for(const query of ["limit=51","module=3",`studentId=${fixture.bob.id}`,`cursor=${randomUUID()}`]){
      expect((await request(server.app).get(`${path}?${query}`).set("Authorization",`Bearer ${admin}`)).status).toBe(400);
    }
  });
  it("keeps Student next-step choices own, explicit, versioned and separate from enrollment authority",async()=>{
    const student=await tokenFor(fixture.alice.id),admin=await tokenFor(fixture.actor.id),attempt=randomUUID();
    const path=`/api/v1/student/training/module-results/${attempt}/choice`;
    const choice={operationId:randomUUID(),expectedVersion:0,choice:"repeat",confirmed:true};
    expect((await request(server.app).get(path)).status).toBe(401);
    expect((await request(server.app).post(path).send(choice)).status).toBe(401);
    expect((await request(server.app).get(path).set("Authorization",`Bearer ${admin}`)).status).toBe(403);
    expect((await request(server.app).post(path).set("Authorization",`Bearer ${admin}`).send(choice)).status).toBe(403);
    const empty=await request(server.app).get(path).set("Authorization",`Bearer ${student}`);
    expect(empty.status).toBe(200);expect(empty.headers["cache-control"]).toBe("no-store");
    expect(empty.body).toEqual({studentId:fixture.alice.id,attemptId:attempt,canChoose:false,version:0,choice:null});
    for(const patch of [{studentId:fixture.bob.id},{targetModule:2},{confirmed:false},{choice:"Elite Training"},{expectedVersion:-1}]){
      expect((await request(server.app).post(path).set("Authorization",`Bearer ${student}`).send({...choice,...patch})).status).toBe(400);
    }
    expect((await request(server.app).post(path).set("Authorization",`Bearer ${student}`).send(choice)).status).toBe(409);
    const recovered=await request(server.app).get(`/api/v1/student/training/module-choice-operations/${choice.operationId}`).set("Authorization",`Bearer ${student}`);
    expect(recovered.status).toBe(200);expect(recovered.body).toEqual({found:false});
    const [counts]=await fixture.admin.$queryRaw<Array<{choices:bigint;packages:bigint}>>`SELECT
      (SELECT count(*) FROM public.module_checklist_choices) AS choices,(SELECT count(*) FROM public.package_entitlements) AS packages`;
    expect(counts).toEqual({choices:0n,packages:0n});
  });
});
