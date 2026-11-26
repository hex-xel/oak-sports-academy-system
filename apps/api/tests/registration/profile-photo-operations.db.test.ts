import {createHash,randomUUID} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {schedulingFixture} from "../scheduling/helpers.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {verifyAuditChain} from "../../src/modules/audit/audit.service.js";

const fixture=createSecurityDatabase();const rollback=new Error("Rollback own photo operations");
const image={mimeType:"image/png",byteSize:5120,width:400,height:400,checksum:"a".repeat(64)};
type Receipt={id:string;operationId:string;version:number;savedAt:string};
type Photo={id:string;userId:string;applicationId:string;state:string;version:number;replacesPhotoId:string|null;cleanupPending:boolean;saveReceipt:Receipt|null};
type Row={outcome:string;payload:{photo:Photo;changed:boolean}|null};
async function rpc(tx:Prisma.TransactionClient,action:string,operation:string,id:string|null=null,version:number|null=null,payload:unknown={}){
  await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
  const [row]=await tx.$queryRaw<Row[]>`SELECT * FROM public.oak_profile_photo_operation(${action},${operation}::uuid,${id}::uuid,${version}::integer,${JSON.stringify(payload)}::jsonb)`;
  await tx.$executeRaw`RESET ROLE`;return row!;
}
function photo(row:Row){expect(row.outcome).toBe("OK");return row.payload!.photo;}
async function lookup(tx:Prisma.TransactionClient){
  await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
  const [row]=await tx.$queryRaw<Array<{photo:{id:string}|null}>>`SELECT public.oak_student_profile_photo() AS photo`;
  await tx.$executeRaw`RESET ROLE`;return row!.photo;
}
async function scoped(run:(tx:Prisma.TransactionClient,original:Awaited<ReturnType<typeof source>>,bobHash:string)=>Promise<void>){
  const original=await source();
  const hash=async(user:string)=>createHash("sha256").update((await createSession(user,{},fixture.runtime)).sessionToken).digest("hex");
  const alice=await hash(fixture.alice.id),bob=await hash(fixture.bob.id);
  await expect(fixture.admin.$transaction(async tx=>{
    await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${alice})`;
    await run(tx,original,bob);throw rollback;
  })).rejects.toBe(rollback);
}
async function source(){
  await schedulingFixture(fixture);
  const enrolled=await fixture.admin.studentEnrollment.findUniqueOrThrow({where:{userId:fixture.alice.id}});
  const consent=await fixture.admin.consentEvidence.create({data:{applicationId:enrolled.applicationId,operationId:randomUUID(),
    policyVersion:"registration-2026-11-06",waiver:true,fitness:true,terms:true}});
  const id=randomUUID();
  return fixture.admin.registrationDocument.create({data:{id,applicationId:enrolled.applicationId,consentId:consent.id,
    operationId:randomUUID(),slot:"PHOTO_2X2",state:"ATTACHED",objectKey:`${enrolled.applicationId}/${id}.png`,...image}});
}

describe("restricted own Profile photo replacement operations",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it("denies unscoped and Admin replacement operations",async()=>{
    await source();
    const operation=randomUUID(),id=randomUUID();
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.oak_profile_photo_operation('STAGE',${operation}::uuid,${id}::uuid,NULL,${JSON.stringify(image)}::jsonb)`).rejects.toThrow();
    await expect(fixture.asUser(fixture.actor.id,tx=>tx.$queryRaw`SELECT * FROM public.oak_profile_photo_operation('STAGE',${operation}::uuid,${id}::uuid,NULL,${JSON.stringify(image)}::jsonb)`)).rejects.toThrow();
  });
  it("keeps the original through staging/readiness and saves/replays once with atomic audit",async()=>{
    await scoped(async(tx,original)=>{
      const operation=randomUUID(),id=randomUUID();
      const staged=photo(await rpc(tx,"STAGE",operation,id,null,image));
      expect(staged).toMatchObject({state:"STAGED",version:1,replacesPhotoId:original.id,userId:fixture.alice.id});
      expect((await rpc(tx,"STAGE",operation,randomUUID(),null,image)).payload?.changed).toBe(false);
      expect(await rpc(tx,"STAGE",operation,randomUUID(),null,{...image,checksum:"b".repeat(64)})).toMatchObject({outcome:"CONFLICT"});
      expect(await rpc(tx,"SAVE",operation,id,1)).toMatchObject({outcome:"CONFLICT"});
      expect(photo(await rpc(tx,"READY",operation,id,1))).toMatchObject({state:"READY",version:2});
      expect((await rpc(tx,"READY",operation,id,1)).payload?.changed).toBe(false);
      expect(await lookup(tx)).toMatchObject({id:original.id});
      const saved=await rpc(tx,"SAVE",operation,id,2);
      expect(photo(saved)).toMatchObject({state:"CURRENT",version:3});
      expect(await lookup(tx)).toMatchObject({id});
      const replay=await rpc(tx,"SAVE",operation,id,2);
      expect(replay.payload?.photo.saveReceipt).toEqual(saved.payload?.photo.saveReceipt);
      expect(replay.payload?.changed).toBe(false);
      expect(await tx.registrationDocument.findUniqueOrThrow({where:{id:original.id}})).toEqual(original);
      const audit=await tx.auditLog.findMany({orderBy:{timestamp:"asc"}});
      expect(audit).toHaveLength(1);expect(verifyAuditChain(audit).valid).toBe(true);
    });
  });
  it("refuses a stale competing save and preserves old receipts after a later replacement",async()=>{
    await scoped(async(tx,original)=>{
      const a=randomUUID(),b=randomUUID(),aId=randomUUID(),bId=randomUUID();
      await rpc(tx,"STAGE",a,aId,null,image);await rpc(tx,"STAGE",b,bId,null,image);
      await rpc(tx,"READY",a,aId,1);await rpc(tx,"READY",b,bId,1);
      const first=photo(await rpc(tx,"SAVE",a,aId,2));
      expect(await rpc(tx,"SAVE",b,bId,2)).toMatchObject({outcome:"CONFLICT"});
      expect(await lookup(tx)).toMatchObject({id:aId});
      const c=randomUUID(),cId=randomUUID();
      expect(photo(await rpc(tx,"STAGE",c,cId,null,image)).replacesPhotoId).toBe(aId);
      await rpc(tx,"READY",c,cId,1);photo(await rpc(tx,"SAVE",c,cId,2));
      expect(await tx.studentProfilePhoto.findUniqueOrThrow({where:{id:aId}})).toMatchObject({state:"RETIRED",cleanupPending:true,saveReceipt:first.saveReceipt});
      expect(photo(await rpc(tx,"SAVE",a,aId,2)).saveReceipt).toEqual(first.saveReceipt);
      expect(await lookup(tx)).toMatchObject({id:cId});
      expect(await tx.studentProfilePhoto.count({where:{state:"CURRENT"}})).toBe(1);
      expect(await tx.registrationDocument.findUniqueOrThrow({where:{id:original.id}})).toEqual(original);
      expect(await tx.auditLog.count({where:{action:"STUDENT_PROFILE_PHOTO_UPDATED"}})).toBe(2);
    });
  });
  it.each([false,true])("cancels an unsaved attempt without changing the original (ready: %s)",async ready=>{
    await scoped(async(tx,original)=>{
      const operation=randomUUID(),id=randomUUID();await rpc(tx,"STAGE",operation,id,null,image);
      if(ready) await rpc(tx,"READY",operation,id,1);
      expect(photo(await rpc(tx,"CANCEL",operation,id,ready ? 2 : 1))).toMatchObject({state:"FAILED",cleanupPending:true});
      expect((await rpc(tx,"CANCEL",operation,id,1)).payload?.changed).toBe(false);
      expect(await rpc(tx,"SAVE",operation,id,ready ? 3 : 2)).toMatchObject({outcome:"CONFLICT"});
      expect(await lookup(tx)).toMatchObject({id:original.id});expect(await tx.auditLog.count()).toBe(0);
    });
  });
  it("rejects foreign operations, owner injection and registration-object reuse",async()=>{
    await scoped(async(tx,original,bob)=>{
      const operation=randomUUID(),id=randomUUID();await rpc(tx,"STAGE",operation,id,null,image);
      expect(await rpc(tx,"STAGE",randomUUID(),original.id,null,image)).toMatchObject({outcome:"CONFLICT"});
      expect(await rpc(tx,"STAGE",randomUUID(),randomUUID(),null,{...image,userId:fixture.bob.id})).toMatchObject({outcome:"INVALID"});
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${bob})`;
      expect(await rpc(tx,"READ",operation,id)).toMatchObject({outcome:"NOT_FOUND"});
      expect(await rpc(tx,"SAVE",operation,id,2)).toMatchObject({outcome:"NOT_FOUND"});
    });
  });
});
