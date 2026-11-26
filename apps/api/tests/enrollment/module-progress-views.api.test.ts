import request from "supertest";
import { randomUUID } from "node:crypto";
import { afterAll,afterEach,beforeAll,beforeEach,describe,expect,it } from "vitest";
import { createApp,type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";
import { changeModuleProgress } from "../../src/modules/enrollment/module-progress.service.js";
import { checkRenewalFoundationSecurity } from "../../scripts/helpers/renewal-security.js";
const fixture=createSecurityDatabase(),helpers=renewalFoundationFixture(fixture);let server:AppRuntime;
const base="/api/v1",self=`${base}/student/training/progress`,picker=`${base}/admin/training/students`;
async function token(id:string){return (await createSession(id,{},fixture.runtime)).sessionToken;}
async function change(action:"COMPLETE"|"REVERSE",version:number){
 const input={operationId:randomUUID(),expectedVersion:version,confirmed:true,...(action==="COMPLETE"?{assessmentNote:"Synthetic private assessment."}:{reason:"Synthetic private correction."})};
 const r=await fixture.asUser(fixture.actor.id,tx=>changeModuleProgress(tx,fixture.alice.id,"1",input,action));
 fixture.ownRenewalRecord("module_progress",r.progressId);fixture.ownRenewalRecord("module_progress_revisions",r.revisionId);fixture.ownRenewalRecord("module_progress_operations",r.operationId);return r;
}
describe("module selection and own public history HTTP",()=>{
 beforeAll(()=>fixture.connect());beforeEach(async()=>{await fixture.reset();server=createApp();});afterEach(()=>server.close());afterAll(async()=>{await prisma.$disconnect();await fixture.close();});
 it("lists only paid module Students, supports name search and denies Student picker access",async()=>{
  await helpers.source();await fixture.admin.user.update({where:{id:fixture.alice.id},data:{displayName:"Synthetic Assessed Student"}});const admin=await token(fixture.actor.id),student=await token(fixture.alice.id);
  const list=await request(server.app).get(picker).set("Authorization",`Bearer ${admin}`);expect(list.status).toBe(200);expect(list.headers["cache-control"]).toBe("no-store");
  expect(list.body.items).toHaveLength(1);expect(list.body.items[0].studentId).toBe(fixture.alice.id);
  const search=await request(server.app).get(`${picker}?search=${encodeURIComponent(list.body.items[0].studentName)}`).set("Authorization",`Bearer ${admin}`);
  expect(search.status).toBe(200);expect(search.body.items).toEqual(list.body.items);
  expect((await request(server.app).get(picker).set("Authorization",`Bearer ${student}`)).status).toBe(403);
  expect((await request(server.app).get(`${picker}?search=no-such-synthetic-name`).set("Authorization",`Bearer ${admin}`)).body.items).toEqual([]);
  await checkRenewalFoundationSecurity(fixture.runtime,"oak_api_test");
 });
 it("returns note-free own current/history after assessment and correction, rejects foreign cursor and user authority",async()=>{
  await helpers.source();await change("COMPLETE",1);await change("REVERSE",2);
  const alice=await token(fixture.alice.id),bob=await token(fixture.bob.id),admin=await token(fixture.actor.id);
  const page=await request(server.app).get(`${self}?limit=1`).set("Authorization",`Bearer ${alice}`);expect(page.status).toBe(200);expect(page.headers["cache-control"]).toBe("no-store");
  expect(page.body.modules[0]).toMatchObject({state:"InProgress",version:3});expect(page.body.history).toHaveLength(1);expect(page.body.nextCursor).not.toBeNull();
  expect(Object.keys(page.body.history[0]).sort()).toEqual(["id","module","version","action","recordedAt"].sort());expect(JSON.stringify(page.body)).not.toContain("Synthetic private");
  const next=await request(server.app).get(`${self}?limit=1&cursor=${page.body.nextCursor}`).set("Authorization",`Bearer ${alice}`);expect(next.status).toBe(200);expect(next.body.history[0].action).toBe("COMPLETE");expect(next.body.nextCursor).toBeNull();
  expect((await request(server.app).get(`${self}?cursor=${page.body.nextCursor}`).set("Authorization",`Bearer ${bob}`)).status).toBe(400);
  expect((await request(server.app).get(`${self}?studentId=${fixture.bob.id}`).set("Authorization",`Bearer ${alice}`)).status).toBe(400);
  expect((await request(server.app).get(self).set("Authorization",`Bearer ${bob}`)).body.modules).toEqual([]);
  expect((await request(server.app).get(self).set("Authorization",`Bearer ${admin}`)).status).toBe(403);
  expect((await request(server.app).get(self)).status).toBe(401);
 });
 it("does not fabricate modules for Experienced training or create rows during untouched reads",async()=>{
  await helpers.source(true);const admin=await token(fixture.actor.id),student=await token(fixture.alice.id);
  const pickerResponse=await request(server.app).get(picker).set("Authorization",`Bearer ${admin}`);expect(pickerResponse.status).toBe(200);expect(pickerResponse.body.items).toEqual([]);
  const response=await request(server.app).get(self).set("Authorization",`Bearer ${student}`);expect(response.status).toBe(200);expect(response.body.modules).toEqual([]);expect(response.body.history).toEqual([]);
  expect(await fixture.admin.moduleProgress.count()).toBe(0);
 });
});
