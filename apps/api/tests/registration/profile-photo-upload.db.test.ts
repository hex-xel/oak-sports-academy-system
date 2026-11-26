import {randomUUID} from "node:crypto";
import {afterAll,beforeAll,beforeEach,describe,expect,it,vi} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {schedulingFixture} from "../scheduling/helpers.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {createProfilePhotoReplacementService} from "../../src/modules/student-profile/profile-photo-replacement.js";
import {imageValidationFixtures} from "../../scripts/helpers/image-validation-fixtures.js";
import type {ImageInput,ValidatedImage} from "../../src/modules/documents/image-validation.js";

const fixture=createSecurityDatabase();let content:ImageInput;
function operation(){const id=randomUUID();fixture.ownProfilePhotoOperation(id);return id;}
async function source(){
  await schedulingFixture(fixture);
  const enrollment=await fixture.admin.studentEnrollment.findUniqueOrThrow({where:{userId:fixture.alice.id}});
  const token=(await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken;
  return {token,applicationId:enrollment.applicationId};
}
function service(){
  const images=new Map<string,ValidatedImage>();
  const controls={uploadFailure:false,lostAck:false,corrupt:false,onDownload:undefined as (()=>Promise<void>)|undefined};
  const upload=vi.fn(async(key:string,image:ValidatedImage)=>{
    // A single-connection round trip can finish only after the service released its transaction.
    await fixture.runtime.$queryRaw`SELECT 1`;
    if(controls.uploadFailure || images.has(key)) throw new Error("Synthetic storage refusal");
    images.set(key,{...image,bytes:Buffer.from(image.bytes)});
    if(controls.lostAck) throw new Error("Synthetic lost acknowledgement");
  });
  const download=vi.fn(async(key:string)=>{
    await fixture.runtime.$queryRaw`SELECT 1`;
    const image=images.get(key);if(!image) throw new Error("Synthetic missing object");
    await controls.onDownload?.();
    return {bytes:controls.corrupt ? Buffer.alloc(image.byteSize,7) : Buffer.from(image.bytes),mimeType:image.mimeType};
  });
  const remove=vi.fn(async(key:string)=>{images.delete(key);});
  return {api:createProfilePhotoReplacementService({client:fixture.runtime,storage:{upload,download,remove}}),controls,upload,download,remove};
}

describe("own Profile replacement provider orchestration",()=>{
  beforeAll(async()=>{await fixture.connect();content=(await imageValidationFixtures()).find(row=>row.accepted)!.input;});
  beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it("verifies real normalized bytes, exposes no storage metadata and saves/replays without another upload",async()=>{
    const {token}=await source();const {api,upload,download}=service();const op=operation();
    const ready=await api.upload(token,{operationId:op},content);
    expect(ready).toMatchObject({operationId:op,state:"Ready",version:2,receipt:null});
    for(const key of ["objectKey","checksum","applicationId","userId"]) expect(ready).not.toHaveProperty(key);
    const request={operationId:op,photoId:ready.id,expectedVersion:ready.version};
    const saved=await api.save(token,request);
    expect(saved).toMatchObject({id:ready.id,operationId:op,version:3});
    expect(await api.save(token,request)).toEqual(saved);
    expect(await api.status(token,op)).toMatchObject({state:"Saved",receipt:saved});
    expect(upload).toHaveBeenCalledTimes(1);expect(download).toHaveBeenCalledTimes(2);
    expect(await fixture.admin.auditLog.count({where:{action:"STUDENT_PROFILE_PHOTO_UPDATED"}})).toBe(1);
  });
  it("recovers a create acknowledgement lost after the exact bytes reached storage",async()=>{
    const {token}=await source();const {api,controls,upload}=service();controls.lostAck=true;const op=operation();
    expect(await api.upload(token,{operationId:op},content)).toMatchObject({state:"Ready"});
    expect(await api.upload(token,{operationId:op},content)).toMatchObject({state:"Ready"});
    expect(upload).toHaveBeenCalledTimes(1);
  });
  it("retains a failed upload's operation and recovers the same attempt on explicit retry",async()=>{
    const {token}=await source();const {api,controls}=service();const op=operation();controls.uploadFailure=true;
    await expect(api.upload(token,{operationId:op},content)).rejects.toMatchObject({code:"INTERNAL_ERROR"});
    const staged=await api.status(token,op);expect(staged).toMatchObject({state:"Staged",version:1});
    controls.uploadFailure=false;
    expect(await api.upload(token,{operationId:op},content)).toMatchObject({id:staged!.id,state:"Ready"});
    expect(await fixture.admin.studentProfilePhoto.count()).toBe(1);
  });
  it("rejects corrupted provider bytes before Ready and before Save",async()=>{
    const {token}=await source();const {api,controls}=service();const op=operation();controls.corrupt=true;
    await expect(api.upload(token,{operationId:op},content)).rejects.toMatchObject({code:"INTERNAL_ERROR"});
    expect(await api.status(token,op)).toMatchObject({state:"Staged"});
    controls.corrupt=false;const ready=await api.upload(token,{operationId:op},content);controls.corrupt=true;
    await expect(api.save(token,{operationId:op,photoId:ready.id,expectedVersion:ready.version})).rejects.toMatchObject({code:"INTERNAL_ERROR"});
    expect(await fixture.admin.studentProfilePhoto.count({where:{state:"CURRENT"}})).toBe(0);
  });
  it("rechecks registration ownership after storage without deleting uncertain objects",async()=>{
    const {token,applicationId}=await source();const {api,controls,remove}=service();const op=operation();
    const ready=await api.upload(token,{operationId:op},content);
    controls.onDownload=async()=>{await fixture.admin.registrationApplication.update({where:{id:applicationId},data:{currentUserId:null}});};
    await expect(api.save(token,{operationId:op,photoId:ready.id,expectedVersion:ready.version})).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(await fixture.admin.studentProfilePhoto.count({where:{state:"CURRENT"}})).toBe(0);expect(remove).not.toHaveBeenCalled();
  });
  it("cancels a Ready attempt and refuses foreign status or owner/key injection",async()=>{
    const {token}=await source();const {api,remove,upload}=service();const op=operation();
    const ready=await api.upload(token,{operationId:op},content);
    expect(await api.cancel(token,{operationId:op,photoId:ready.id,expectedVersion:ready.version})).toMatchObject({state:"Cancelled"});
    expect(await fixture.admin.studentProfilePhoto.findUniqueOrThrow({where:{id:ready.id}})).toMatchObject({cleanupPending:true,state:"FAILED"});
    expect(remove).not.toHaveBeenCalled();
    const bob=(await createSession(fixture.bob.id,{},fixture.runtime)).sessionToken;
    expect(await api.status(bob,op)).toBeNull();
    await expect(api.upload(token,{operationId:operation(),objectKey:"foreign"},content)).rejects.toThrow();
    expect(upload).toHaveBeenCalledTimes(1);
  });
  it("authorizes before image decoding and rejects invalid files without staging storage",async()=>{
    const {token}=await source();const {api,upload}=service();
    const invalid={bytes:Buffer.alloc(1),fileName:"bad.png",mimeType:"image/png"};
    const admin=(await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken;
    await expect(api.upload(admin,{operationId:operation()},invalid)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(api.upload(token,{operationId:operation()},invalid)).rejects.toMatchObject({code:"UPLOAD_INVALID"});
    expect(await fixture.admin.studentProfilePhoto.count()).toBe(0);expect(upload).not.toHaveBeenCalled();
  });
});
