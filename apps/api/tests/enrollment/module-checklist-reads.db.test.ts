import {createHash,randomUUID} from "node:crypto";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {MODULE_EVALUATION_CHECKLISTS,MODULE_EVALUATION_CHECKLIST_VERSION} from "@oak/shared";
import {createSecurityDatabase} from "../helpers/db.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {readOwnModuleChecklists,readAdminModuleChecklists} from "../../src/modules/enrollment/module-checklist.service.js";

const fixture=createSecurityDatabase();
const rollback=new Error("Rollback own checklist read review");
describe("own saved checklist results and notification feed",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it("returns an empty own feed and refuses Admin access or an owner selector",async()=>{
    expect(await fixture.asUser(fixture.alice.id,tx=>readOwnModuleChecklists(tx,{}))).toMatchObject({studentId:fixture.alice.id,items:[],nextCursor:null});
    await expect(fixture.asUser(fixture.actor.id,tx=>readOwnModuleChecklists(tx,{}))).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(fixture.asUser(fixture.alice.id,tx=>readOwnModuleChecklists(tx,{studentId:fixture.bob.id}))).rejects.toThrow();
    await expect(fixture.asUser(fixture.alice.id,tx=>readOwnModuleChecklists(tx,{cursor:randomUUID()}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  });
  it("requires Admin scope for editor hints and validates a selected Student's history cursor",async()=>{
    await expect(fixture.asUser(fixture.alice.id,tx=>readAdminModuleChecklists(tx,fixture.alice.id,{}))).rejects.toMatchObject({code:"FORBIDDEN"});
    const empty=await fixture.asUser(fixture.actor.id,tx=>readAdminModuleChecklists(tx,fixture.alice.id,{}));
    expect(empty).toMatchObject({studentId:fixture.alice.id,eligibleStudent:false,items:[],nextCursor:null});
    expect(empty.modules).toEqual([{module:1,version:0,qualifyingPresentSessions:0,canRecord:false},{module:2,version:0,qualifyingPresentSessions:0,canRecord:false}]);
    await expect(fixture.asUser(fixture.actor.id,tx=>readAdminModuleChecklists(tx,fixture.alice.id,{cursor:randomUUID()}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  });
  it("paginates only own frozen results, returns result guidance, and hides foreign detail",async()=>{
    const aliceToken=(await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken;
    const bobToken=(await createSession(fixture.bob.id,{},fixture.runtime)).sessionToken;
    const adminToken=(await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken;
    const aliceHash=createHash("sha256").update(aliceToken).digest("hex"),bobHash=createHash("sha256").update(bobToken).digest("hex");
    try{await fixture.admin.$transaction(async tx=>{
      const ids=[randomUUID(),randomUUID(),randomUUID()];
      // Projection-only structural records: these inserts do not exercise or
      // authorize the Admin ten-session writer, which has separate tests.
      for(let index=0;index<ids.length;index++){
        const owner=index===2 ? fixture.bob.id : fixture.alice.id;
        const recordedAt=new Date(Date.now()-(index+1)*60_000);
        await tx.$executeRaw`INSERT INTO public.module_checklist_attempts
          (id,"studentId","actorId",module,attempt,"operationId","requestHash","checklistVersion","checklistSnapshot","demonstratedCriterionIds",result,remarks,"recordedAt")
          VALUES(${ids[index]}::uuid,${owner}::uuid,${fixture.actor.id}::uuid,1,${index+1},${randomUUID()}::uuid,${"a".repeat(64)},
          ${MODULE_EVALUATION_CHECKLIST_VERSION},${JSON.stringify(MODULE_EVALUATION_CHECKLISTS[1])}::jsonb,'["punches"]'::jsonb,
          ${index===0 ? "Needs improvement" : "Passed"},'Synthetic private assessment remarks',${recordedAt}::timestamptz)`;
        await tx.$executeRaw`INSERT INTO public.module_checklist_notifications("attemptId","studentId",module,"createdAt")
          VALUES(${ids[index]}::uuid,${owner}::uuid,1,${recordedAt}::timestamptz)`;
      }
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${createHash("sha256").update(adminToken).digest("hex")})`;
      const admin=await readAdminModuleChecklists(tx,fixture.alice.id,{limit:1});
      expect(admin.items.map(item=>item.id)).toEqual([ids[0]]);expect(admin.nextCursor).toBe(ids[0]);
      expect(admin.modules[0]).toMatchObject({module:1,version:2,qualifyingPresentSessions:0,canRecord:false});
      const adminOlder=await readAdminModuleChecklists(tx,fixture.alice.id,{limit:1,cursor:admin.nextCursor!});
      expect(adminOlder.items.map(item=>item.id)).toEqual([ids[1]]);expect(adminOlder.nextCursor).toBeNull();
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${aliceHash})`;
      const first=await readOwnModuleChecklists(tx,{limit:1});
      expect(first.items).toHaveLength(1);expect(first.nextCursor).toBe(ids[0]);
      expect(first.items[0]).toMatchObject({id:ids[0],result:"Needs improvement",remarks:"Synthetic private assessment remarks",
        checklist:MODULE_EVALUATION_CHECKLISTS[1],demonstratedCriterionIds:["punches"],guidance:{recommendedAction:"repeat",proceedTo:"Module 2"}});
      const second=await readOwnModuleChecklists(tx,{limit:1,cursor:first.nextCursor!});
      expect(second.items[0]).toMatchObject({id:ids[1],guidance:{recommendedAction:"proceed",proceedTo:"Module 2"}});
      expect(second.nextCursor).toBeNull();
      expect((await readOwnModuleChecklists(tx,{attemptId:ids[0],limit:1})).items).toEqual(first.items);
      expect((await readOwnModuleChecklists(tx,{attemptId:ids[2]})).items).toEqual([]);
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${bobHash})`;
      const bob=await readOwnModuleChecklists(tx,{});expect(bob.items.map(item=>item.id)).toEqual([ids[2]]);
      expect((await readOwnModuleChecklists(tx,{attemptId:ids[0]})).items).toEqual([]);
      throw rollback;
    });throw new Error("Expected read fixture rollback.");}catch(error){if(error!==rollback) throw error;}
  });
});
