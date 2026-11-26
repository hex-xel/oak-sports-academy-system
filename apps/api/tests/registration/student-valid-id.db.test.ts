import {createHash,randomUUID} from "node:crypto";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {schedulingFixture} from "../scheduling/helpers.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {createStudentValidIdService} from "../../src/modules/student-profile/student-valid-id.js";
const fixture=createSecurityDatabase();
const bytes=Buffer.alloc(5120,7),checksum=createHash("sha256").update(bytes).digest("hex");
async function source(state:"ATTACHED"|"READY"="ATTACHED"){
 await schedulingFixture(fixture);
 const enrollment=await fixture.admin.studentEnrollment.findUniqueOrThrow({where:{userId:fixture.alice.id}});
 const birth=new Date();birth.setUTCFullYear(birth.getUTCFullYear()-20);
 await fixture.admin.studentProfile.create({data:{applicationId:enrollment.applicationId,firstName:"Synthetic",surname:"ID Viewer",gender:"female",
  dateOfBirth:birth,ageAtSubmission:20,mobile:"9171234567",houseAndLot:"Synthetic",barangay:"Synthetic",municipality:"Taguig",province:"Metro Manila",validIdType:"school-id"}});
 const consent=await fixture.admin.consentEvidence.create({data:{applicationId:enrollment.applicationId,operationId:randomUUID(),policyVersion:"registration-2026-11-06",waiver:true,fitness:true,terms:true}});
 const id=randomUUID();
 const document=await fixture.admin.registrationDocument.create({data:{id,applicationId:enrollment.applicationId,consentId:consent.id,operationId:randomUUID(),slot:"VALID_ID",state,
  objectKey:`${enrollment.applicationId}/${id}.png`,mimeType:"image/png",byteSize:bytes.length,width:400,height:400,checksum}});
 return {document,applicationId:enrollment.applicationId};
}
const lookup=(id:string)=>fixture.asUser(id,tx=>tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_student_valid_id() AS value`);
describe("private own submitted valid ID",()=>{
 beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
 it("exposes only attached own ID sides and keeps direct Student table access closed",async()=>{
  const {document}=await source();
  expect((await lookup(fixture.alice.id))[0]?.value).toMatchObject({studentId:fixture.alice.id,front:{id:document.id},back:null});
  const foreign=(await lookup(fixture.bob.id))[0]?.value as {front:unknown;back:unknown}|null;
  expect(foreign?.front??null).toBeNull();expect(foreign?.back??null).toBeNull();
  await expect(lookup(fixture.actor.id)).rejects.toThrow();
  expect(await fixture.asUser(fixture.alice.id,tx=>tx.registrationDocument.findMany())).toEqual([]);
 });
 it("does not expose unattached READY images",async()=>{await source("READY");expect((await lookup(fixture.alice.id))[0]?.value).toMatchObject({front:null,back:null});});
 it("returns status without storage keys and verifies bytes for viewing",async()=>{
  const {document}=await source();const token=(await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken;
  let corrupt=false;
  const service=createStudentValidIdService({client:fixture.runtime,storage:{upload:async()=>{},remove:async()=>{},download:async key=>{
   expect(key).toBe(document.objectKey);return {bytes:corrupt?Buffer.alloc(5120,8):bytes,mimeType:"image/png"};}}});
  expect(await service.summary(token)).toMatchObject({studentId:fixture.alice.id,front:true,back:false});
  expect(JSON.stringify(await service.summary(token))).not.toContain(document.objectKey);
  expect((await service.content(token,"front"))?.bytes).toEqual(bytes);
  expect(await service.content(token,"back")).toBeNull();
  corrupt=true;await expect(service.content(token,"front")).rejects.toMatchObject({code:"INTERNAL_ERROR"});
 });
 it("fails closed if the current application changes during private storage access",async()=>{
  const {applicationId}=await source();const token=(await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken;
  const service=createStudentValidIdService({client:fixture.runtime,storage:{upload:async()=>{},remove:async()=>{},download:async()=>{
   await fixture.admin.registrationApplication.update({where:{id:applicationId},data:{currentUserId:null}});return {bytes,mimeType:"image/png"};}}});
  await expect(service.content(token,"front")).rejects.toMatchObject({code:"INTERNAL_ERROR"});
 });
});
