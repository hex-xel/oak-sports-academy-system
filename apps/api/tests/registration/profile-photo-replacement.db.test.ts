import {randomUUID} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {schedulingFixture} from "../scheduling/helpers.js";
import {checkProfilePhotoReplacementSecurity} from "../../scripts/helpers/profile-photo-security.js";

const fixture=createSecurityDatabase();const rollback=new Error("Rollback replacement photo foundation");
function photo(applicationId:string,userId:string){
  const id=randomUUID();return {id,applicationId,userId,operationId:randomUUID(),replacesPhotoId:null as string|null,
    objectKey:`${applicationId}/${id}.png`,mimeType:"image/png",byteSize:5120,width:400,height:400,checksum:"a".repeat(64),
    state:"STAGED",readyAt:null as Date|null,savedAt:null as Date|null,retiredAt:null as Date|null,cleanupPending:false};
}
async function insert(tx:Prisma.TransactionClient,p:ReturnType<typeof photo>){
  await tx.$executeRaw`INSERT INTO public.student_profile_photos
    (id,"applicationId","userId","operationId","replacesPhotoId","objectKey","mimeType","byteSize",width,height,checksum,state,"readyAt","savedAt","retiredAt","cleanupPending","saveReceipt")
    VALUES(${p.id}::uuid,${p.applicationId}::uuid,${p.userId}::uuid,${p.operationId}::uuid,${p.replacesPhotoId}::uuid,
      ${p.objectKey},${p.mimeType},${p.byteSize},${p.width},${p.height},${p.checksum},${p.state},${p.readyAt},${p.savedAt},${p.retiredAt},${p.cleanupPending},
      ${p.savedAt ? JSON.stringify({id:p.id,operationId:p.operationId,version:1,savedAt:p.savedAt.toISOString()}) : null}::jsonb)`;
}
async function source(){
  await schedulingFixture(fixture);
  const own=await fixture.admin.studentEnrollment.findUniqueOrThrow({where:{userId:fixture.alice.id}});
  return photo(own.applicationId,fixture.alice.id);
}

describe("private Profile photo replacement foundation",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it("retains private table and platform/runtime isolation",async()=>{
    await checkProfilePhotoReplacementSecurity(fixture.runtime);
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.student_profile_photos`).rejects.toThrow();
    await expect(fixture.asUser(fixture.alice.id,tx=>tx.$queryRaw`SELECT * FROM public.student_profile_photos`)).rejects.toThrow();
  });
  it("stores staged/ready metadata separately from registration attachments",async()=>{
    const p=await source();
    await expect(fixture.admin.$transaction(async tx=>{
      await insert(tx,p);
      const ready=photo(p.applicationId,p.userId);await insert(tx,{...ready,state:"READY",readyAt:new Date()});
      expect(await tx.studentProfilePhoto.count()).toBe(2);
      expect(await tx.registrationDocument.count()).toBe(0);
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it("refuses an application owned by another Student",async()=>{
    const p=await source();
    await expect(fixture.admin.$transaction(tx=>insert(tx,{...p,userId:fixture.bob.id}))).rejects.toThrow();
  });
  it("allows only one saved current photo and one operation per Student",async()=>{
    const p=await source();
    for(const duplicateOperation of [false,true]){
      await expect(fixture.admin.$transaction(async tx=>{
        const saved=new Date();await insert(tx,{...p,state:"CURRENT",readyAt:saved,savedAt:saved});
        const next=photo(p.applicationId,p.userId);
        await insert(tx,duplicateOperation ? {...next,operationId:p.operationId} : {...next,state:"CURRENT",readyAt:saved,savedAt:saved});
      })).rejects.toThrow();
    }
  });
  it("rejects invalid image metadata, storage keys and premature current/cleanup states",async()=>{
    const p=await source();
    for(const patch of [{byteSize:5119},{width:399},{width:8192,height:8192},{mimeType:"application/pdf"},{checksum:"z".repeat(64)},
      {objectKey:`${fixture.bob.id}/${p.id}.png`},{replacesPhotoId:p.id},{state:"CURRENT"},{cleanupPending:true}]){
      await expect(fixture.admin.$transaction(tx=>insert(tx,{...p,...patch}))).rejects.toThrow();
    }
  });
});
