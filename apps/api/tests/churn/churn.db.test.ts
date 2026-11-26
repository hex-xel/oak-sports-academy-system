import {randomUUID} from "node:crypto";
import {afterAll,beforeAll,beforeEach,describe,it,expect} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {readChurn,writeChurn,recoverChurn} from "../../src/modules/churn/churn.service.js";
const fixture=createSecurityDatabase(),rollback=new Error("Rollback synthetic churn review");
describe("private Admin synthetic churn persistence",()=>{
 beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
 it("keeps table access and Student RPC access closed",async()=>{
  await expect(fixture.runtime.$queryRaw`SELECT * FROM public.synthetic_churn_events`).rejects.toThrow();
  await expect(fixture.asUser(fixture.alice.id,tx=>readChurn(tx))).rejects.toThrow();
 });
 it("saves immutable assessments/follow-ups, replays once and rejects stale/changed intents",async()=>{
  await expect(fixture.asUser(fixture.actor.id,async tx=>{
   const page=await readChurn(tx);expect(page.synthetic).toBe(true);expect(page.items).toHaveLength(12);
   const scenario=page.items[0]!;
   const [forged]=await tx.$queryRaw<Array<{value:{outcome:string}}>>`SELECT public.oak_synthetic_churn_write(${scenario.id},${randomUUID()}::uuid,${scenario.version}::integer,${JSON.stringify({kind:"ASSESS",assessment:{...scenario.current,classification:"Invented"}})}::jsonb,true) AS value`;
   expect(forged?.value.outcome).toBe("INVALID");
   const intent={kind:"ASSESS",operationId:randomUUID(),expectedVersion:scenario.version,confirmed:true};
   const receipt=await writeChurn(tx,scenario.id,intent);expect(receipt.assessment).toEqual(scenario.current);
   expect(await writeChurn(tx,scenario.id,intent)).toEqual(receipt);expect(await recoverChurn(tx,intent.operationId)).toEqual({receipt});
   await expect(writeChurn(tx,scenario.id,{...intent,operationId:randomUUID()})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
   const follow={kind:"FOLLOW_UP",operationId:randomUUID(),expectedVersion:receipt.version,assessmentVersion:receipt.version,status:"Contacted",note:"Synthetic check-in only",confirmed:true};
   const saved=await writeChurn(tx,scenario.id,follow);expect(saved).toMatchObject({status:"Contacted",assessmentVersion:receipt.version});
   expect(await writeChurn(tx,scenario.id,follow)).toEqual(saved);
   await expect(writeChurn(tx,scenario.id,{...follow,note:"Changed"})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
   expect((await readChurn(tx)).items[0]?.history).toHaveLength(2);throw rollback;
  })).rejects.toBe(rollback);
 });
});
