import request from "supertest";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it,vi } from "vitest";
vi.mock("expo-constants",()=>({default:{}}));vi.mock("expo-secure-store",()=>({}));
import {parseEvaluationPage,evaluationRange} from "../../../mobile/lib/module-3-schedule-api.js";
import {parseEvaluationChanges} from "../../../mobile/lib/evaluation-changes-api.js";
import {enrollmentFixture} from "../enrollment/helpers.js";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createSecurityDatabase } from "../helpers/db.js";

const fixture = createSecurityDatabase(); let server: AppRuntime;
const token = async (userId: string) => (await createSession(userId, {}, fixture.runtime)).sessionToken;
const adminPath = "/api/v1/admin/schedule/module-3";
const range = () => ({ from: new Date(Date.now()-86_400_000).toISOString(), to: new Date(Date.now()+7*86_400_000).toISOString() });

describe("Module 3 booking HTTP permission and strict-input boundaries", () => {
  beforeAll(() => fixture.connect()); beforeEach(async () => { await fixture.reset(); server=createApp(); });
  afterEach(() => server.close()); afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });
  it.each([false,true])("passes real empty schedule/history responses through mobile parsers (Experienced: %s)",async experienced=>{
    await enrollmentFixture(fixture,fixture.alice.id,experienced);
    const auth=await token(fixture.alice.id),month="2026-11",interval=evaluationRange(month);
    for(const interactive of [false,true]){
      const calendar=await request(server.app).get("/api/v1/student/module-3/schedule")
        .query({...interval,limit:20,...(interactive ? {activity:"interactive"} : {})}).set("Authorization",`Bearer ${auth}`);
      expect(calendar.status).toBe(200);expect(calendar.headers["cache-control"]).toBe("no-store");
      expect(parseEvaluationPage(calendar.body,fixture.alice.id,month)).toEqual({studentId:fixture.alice.id,items:[],nextCursor:null});
      const history=await request(server.app).get("/api/v1/student/module-3/schedule/changes")
        .query({limit:20,...(interactive ? {activity:"interactive"} : {})}).set("Authorization",`Bearer ${auth}`);
      expect(history.status).toBe(200);expect(history.headers["cache-control"]).toBe("no-store");
      expect(parseEvaluationChanges(history.body,fixture.alice.id)).toEqual({studentId:fixture.alice.id,items:[],nextCursor:null});
    }
  });
  it("returns no-store own pages and denies Admin/Student cross-role reads", async () => {
    const admin=await token(fixture.actor.id), student=await token(fixture.alice.id);
    expect((await request(server.app).get(`${adminPath}/sessions`).query(range())).status).toBe(401);
    expect((await request(server.app).get(`${adminPath}/sessions`).query(range()).set("Authorization",`Bearer ${student}`)).status).toBe(403);
    const own=await request(server.app).get("/api/v1/student/module-3/schedule").query(range()).set("Authorization",`Bearer ${student}`);
    expect(own.status).toBe(200); expect(own.headers["cache-control"]).toBe("no-store");
    expect(own.body).toEqual({studentId:fixture.alice.id,items:[],nextCursor:null});
    expect((await request(server.app).get("/api/v1/student/module-3/schedule").query(range()).set("Authorization",`Bearer ${admin}`)).status).toBe(403);
  });
  it("protects candidate data and rejects ownership overrides and invalid ranges", async () => {
    const admin=await token(fixture.actor.id), student=await token(fixture.alice.id);
    expect((await request(server.app).get(`${adminPath}/candidates`).set("Authorization",`Bearer ${student}`)).status).toBe(403);
    const candidates=await request(server.app).get(`${adminPath}/candidates`).set("Authorization",`Bearer ${admin}`);
    expect(candidates.status).toBe(200); expect(candidates.body).toEqual({items:[],nextCursor:null});
    expect((await request(server.app).get("/api/v1/student/module-3/schedule").query({...range(),studentId:fixture.bob.id}).set("Authorization",`Bearer ${student}`)).status).toBe(400);
    expect((await request(server.app).get(`${adminPath}/sessions`).query({from:"bad",to:"bad"}).set("Authorization",`Bearer ${admin}`)).status).toBe(400);
  });
  it("requires Admin permission and strict versioned confirmed mutations", async () => {
    const admin=await token(fixture.actor.id), student=await token(fixture.alice.id);
    const from=new Date(Date.now()+86_400_000), to=new Date(from.getTime()+60*60_000);
    const body={operationId:randomUUID(),startsAt:from.toISOString(),endsAt:to.toISOString(),ageBandId:randomUUID(),areaId:randomUUID(),capacity:10,applicationIds:[]};
    expect((await request(server.app).post(`${adminPath}/sessions`).set("Authorization",`Bearer ${student}`).send(body)).status).toBe(403);
    expect((await request(server.app).post(`${adminPath}/sessions`).set("Authorization",`Bearer ${admin}`).send({...body,fee:3999})).status).toBe(400);
    expect((await request(server.app).post(`${adminPath}/sessions/${randomUUID()}/publish`).set("Authorization",`Bearer ${admin}`).send({...body,expectedVersion:1})).status).toBe(400);
    expect((await request(server.app).post(`${adminPath}/sessions/${randomUUID()}/cancel`).set("Authorization",`Bearer ${admin}`).send({operationId:randomUUID(),expectedVersion:1,reason:"Synthetic"})).status).toBe(400);
    expect(await fixture.admin.$queryRaw`SELECT id FROM public.module_3_sessions`).toEqual([]);
  });
  it("scopes immutable notices to the Student and rejects foreign cursor/owner selectors", async () => {
    const student=await token(fixture.alice.id), admin=await token(fixture.actor.id);
    const path="/api/v1/student/module-3/schedule/changes";
    const response=await request(server.app).get(path).set("Authorization",`Bearer ${student}`);
    expect(response.status).toBe(200); expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toEqual({studentId:fixture.alice.id,items:[],nextCursor:null});
    expect((await request(server.app).get(path).set("Authorization",`Bearer ${admin}`)).status).toBe(403);
    expect((await request(server.app).get(path).query({studentId:fixture.bob.id}).set("Authorization",`Bearer ${student}`)).status).toBe(400);
    expect((await request(server.app).get(path).query({cursor:randomUUID()}).set("Authorization",`Bearer ${student}`)).status).toBe(409);
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.module_3_schedule_events`).rejects.toThrow();
  });
});
