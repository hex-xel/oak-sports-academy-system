import {randomUUID} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {schedulingFixture} from "../scheduling/helpers.js";
const fixture=createSecurityDatabase(),rollback=new Error("Rollback photo cleanup review");
async function candidates(tx:Prisma.TransactionClient){
  await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
  const rows=await tx.$queryRaw<Array<{id:string;objectKey:string}>>`SELECT * FROM public.oak_profile_photo_cleanup_candidates()`;
  await tx.$executeRaw`RESET ROLE`;return rows;
}
async function finish(tx:Prisma.TransactionClient,id:string,key:string){
  await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
  const [row]=await tx.$queryRaw<Array<{done:boolean}>>`SELECT public.oak_finish_profile_photo_cleanup(${id}::uuid,${key}) AS done`;
  await tx.$executeRaw`RESET ROLE`;return row!.done;
}
async function scoped(run:(tx:Prisma.TransactionClient,insert:(state:string,ageHours:number)=>Promise<{id:string;objectKey:string}>)=>Promise<void>){
  await schedulingFixture(fixture);
  const enrollment=await fixture.admin.studentEnrollment.findUniqueOrThrow({where:{userId:fixture.alice.id}});
  await expect(fixture.admin.$transaction(async tx=>{
    const insert=async(state:string,ageHours:number)=>{
      const id=randomUUID(),operationId=randomUUID(),objectKey=`${enrollment.applicationId}/${id}.png`;
      const old=new Date(Date.now()-ageHours*3_600_000),saved=["CURRENT","RETIRED"].includes(state);
      await tx.studentProfilePhoto.create({data:{id,operationId,objectKey,applicationId:enrollment.applicationId,userId:fixture.alice.id,
        mimeType:"image/png",byteSize:5120,width:400,height:400,checksum:"a".repeat(64),state,createdAt:old,updatedAt:old,
        readyAt:state==="STAGED" ? null : old,savedAt:saved ? old : null,retiredAt:["FAILED","RETIRED"].includes(state) ? old : null,
        cleanupPending:["FAILED","RETIRED"].includes(state),
        ...(saved ? {saveReceipt:{id,operationId,version:1,savedAt:old.toISOString()}} : {})}});
      return {id,objectKey};
    };
    await run(tx,insert);throw rollback;
  })).rejects.toBe(rollback);
}
describe("restricted terminal profile photo cleanup queue",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it("selects only old terminal replacements and never a current photo or recent attempt",async()=>{
    await scoped(async(tx,insert)=>{
      const current=await insert("CURRENT",48),retired=await insert("RETIRED",48),failed=await insert("FAILED",1);
      await insert("STAGED",1);await insert("READY",1);await insert("FAILED",0);
      const rows=await candidates(tx);expect(rows.map(p=>p.id).sort()).toEqual([retired.id,failed.id].sort());
      expect(await finish(tx,current.id,current.objectKey)).toBe(false);
      expect(await finish(tx,failed.id,"foreign-key")).toBe(false);
      expect(await finish(tx,failed.id,failed.objectKey)).toBe(true);
      expect(await tx.studentProfilePhoto.findUniqueOrThrow({where:{id:failed.id}})).toMatchObject({cleanupPending:false,cleanedAt:expect.any(Date)});
      expect(await candidates(tx)).toEqual([]);
    });
  });
  it("expires abandoned uploads first and revisits deletion tombstones for late provider writes",async()=>{
    await scoped(async(tx,insert)=>{
      const staged=await insert("STAGED",25),ready=await insert("READY",25),retired=await insert("RETIRED",48);
      expect((await candidates(tx)).map(p=>p.id)).toEqual([retired.id]);
      for(const p of [staged,ready]) expect(await tx.studentProfilePhoto.findUniqueOrThrow({where:{id:p.id}})).toMatchObject({state:"FAILED",cleanupPending:true,version:2});
      expect(await finish(tx,retired.id,retired.objectKey)).toBe(true);
      const old=new Date(Date.now()-25*3_600_000);
      await tx.studentProfilePhoto.update({where:{id:retired.id},data:{cleanedAt:old,updatedAt:old}});
      expect((await candidates(tx)).map(p=>p.id)).toEqual([retired.id]);
      expect(await tx.studentProfilePhoto.findUniqueOrThrow({where:{id:retired.id}})).toMatchObject({cleanupPending:true,cleanedAt:null});
    });
  });
  it("bounds each batch and denies platform execution",async()=>{
    await scoped(async(tx,insert)=>{
      for(let i=0;i<27;i++) await insert("FAILED",1);
      expect(await candidates(tx)).toHaveLength(25);
      expect(await candidates(tx)).toHaveLength(2);
      const [row]=await tx.$queryRaw<Array<{safe:boolean}>>`SELECT NOT EXISTS(SELECT 1 FROM pg_roles r
        WHERE r.rolname IN('anon','authenticated','service_role') AND
         (has_function_privilege(r.oid,'public.oak_profile_photo_cleanup_candidates()','EXECUTE') OR
          has_function_privilege(r.oid,'public.oak_finish_profile_photo_cleanup(uuid,text)','EXECUTE'))) AS safe`;
      expect(row?.safe).toBe(true);
    });
  });
  it("refuses cleanup if a key is also retained by a registration attachment",async()=>{
    await scoped(async(tx,insert)=>{
      const p=await insert("FAILED",1);
      const photo=await tx.studentProfilePhoto.findUniqueOrThrow({where:{id:p.id}});
      const consent=await tx.consentEvidence.create({data:{applicationId:photo.applicationId,operationId:randomUUID(),
        policyVersion:"registration-2026-11-06",waiver:true,fitness:true,terms:true}});
      await tx.registrationDocument.create({data:{id:p.id,applicationId:photo.applicationId,consentId:consent.id,
        operationId:randomUUID(),objectKey:p.objectKey,slot:"PHOTO_2X2",state:"ATTACHED",mimeType:"image/png",
        byteSize:5120,width:400,height:400,checksum:"a".repeat(64)}});
      expect(await candidates(tx)).toEqual([]);expect(await finish(tx,p.id,p.objectKey)).toBe(false);
      expect(await tx.registrationDocument.findUniqueOrThrow({where:{id:p.id}})).toMatchObject({state:"ATTACHED",objectKey:p.objectKey});
    });
  });
});
