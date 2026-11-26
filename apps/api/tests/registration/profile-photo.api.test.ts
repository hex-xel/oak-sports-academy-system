import {randomUUID} from "node:crypto";
import request from "supertest";
import {afterAll,afterEach,beforeAll,beforeEach,describe,expect,it,vi} from "vitest";
import {createApp,type AppRuntime} from "../../src/app.js";
import {prisma} from "../../src/lib/prisma.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {createSecurityDatabase} from "../helpers/db.js";
import {schedulingFixture} from "../scheduling/helpers.js";
import {imageValidationFixtures} from "../../scripts/helpers/image-validation-fixtures.js";
import type {ImageInput,ValidatedImage} from "../../src/modules/documents/image-validation.js";

const fixture=createSecurityDatabase();let server:AppRuntime;let image:ImageInput;
const objects=new Map<string,ValidatedImage>();let pause:(()=>Promise<void>)|undefined;
const storage={
  upload:vi.fn(async(key:string,value:ValidatedImage)=>{await pause?.();objects.set(key,{...value,bytes:Buffer.from(value.bytes)});}),
  download:vi.fn(async(key:string)=>{const value=objects.get(key);if(!value) throw new Error("Synthetic missing object");return {bytes:value.bytes,mimeType:value.mimeType};}),
  remove:vi.fn(async(key:string)=>{objects.delete(key);}),
};
const base="/api/v1/student/profile/photo";
const operation=()=>{const id=randomUUID();fixture.ownProfilePhotoOperation(id);return id;};
const token=async(user:string)=>(await createSession(user,{},fixture.runtime)).sessionToken;
const upload=(bearer:string,op=operation())=>request(server.app).post(`${base}/upload`).set("Authorization",`Bearer ${bearer}`)
  .set("Content-Type",image.mimeType).set("X-File-Extension",image.mimeType==="image/png" ? "png" : "jpg").set("X-Photo-Operation-Id",op).send(image.bytes);

describe("own Profile photo HTTP boundaries",()=>{
  beforeAll(async()=>{await fixture.connect();image=(await imageValidationFixtures()).find(row=>row.accepted)!.input;});
  beforeEach(async()=>{await fixture.reset();objects.clear();pause=undefined;vi.clearAllMocks();server=createApp({profilePhotoStorage:storage});});
  afterEach(()=>server.close());afterAll(async()=>{await prisma.$disconnect();await fixture.close();});

  it("uploads, reads status, saves and serves only verified current bytes with no-store",async()=>{
    await schedulingFixture(fixture);const bearer=await token(fixture.alice.id),op=operation();
    expect((await request(server.app).get(base).set("Authorization",`Bearer ${bearer}`)).status).toBe(204);
    const ready=await upload(bearer,op);expect(ready.status).toBe(200);expect(ready.body.state).toBe("Ready");
    expect(ready.headers["cache-control"]).toBe("no-store");
    for(const key of ["objectKey","checksum","applicationId","userId"]) expect(ready.body).not.toHaveProperty(key);
    expect((await request(server.app).get(base).set("Authorization",`Bearer ${bearer}`)).status).toBe(204);
    const status=await request(server.app).get(`${base}/operations/${op}`).set("Authorization",`Bearer ${bearer}`);
    expect(status.status).toBe(200);expect(status.body.attempt).toEqual(ready.body);
    const body={operationId:op,photoId:ready.body.id,expectedVersion:ready.body.version};
    const saved=await request(server.app).post(`${base}/save`).set("Authorization",`Bearer ${bearer}`).send(body);
    expect(saved.status).toBe(200);expect(saved.body).toMatchObject({id:ready.body.id,operationId:op,version:3});
    const replay=await request(server.app).post(`${base}/save`).set("Authorization",`Bearer ${bearer}`).send(body);
    expect(replay.body).toEqual(saved.body);expect(storage.upload).toHaveBeenCalledTimes(1);
    const current=await request(server.app).get(base).set("Authorization",`Bearer ${bearer}`);
    expect(current.status).toBe(200);expect(current.headers["cache-control"]).toBe("no-store");
    expect(Buffer.isBuffer(current.body)).toBe(true);expect(current.body).toEqual([...objects.values()][0]!.bytes);
  });

  it("denies missing authentication, Admin upload and foreign selectors without storage effects",async()=>{
    await schedulingFixture(fixture);const admin=await token(fixture.actor.id),student=await token(fixture.alice.id);
    expect((await request(server.app).get(`${base}/operations/${randomUUID()}`)).status).toBe(401);
    expect((await upload(admin)).status).toBe(403);
    expect((await request(server.app).get(`${base}/operations/${randomUUID()}?studentId=${fixture.bob.id}`).set("Authorization",`Bearer ${student}`)).status).toBe(400);
    expect(storage.upload).not.toHaveBeenCalled();expect(storage.download).not.toHaveBeenCalled();
    expect(await fixture.admin.studentProfilePhoto.count()).toBe(0);
  });

  it("rejects forged saves, hides foreign attempts and cancels only the owner's unsaved replacement",async()=>{
    await schedulingFixture(fixture);const alice=await token(fixture.alice.id),bob=await token(fixture.bob.id),op=operation();
    const ready=await upload(alice,op);expect(ready.status).toBe(200);
    const body={operationId:op,photoId:ready.body.id,expectedVersion:ready.body.version};
    const foreign=await request(server.app).get(`${base}/operations/${op}`).set("Authorization",`Bearer ${bob}`);
    expect(foreign.status).toBe(200);expect(foreign.body).toEqual({attempt:null});
    expect((await request(server.app).post(`${base}/save`).set("Authorization",`Bearer ${bob}`).send(body)).status).toBe(409);
    expect((await request(server.app).post(`${base}/save`).set("Authorization",`Bearer ${alice}`).send({...body,userId:fixture.bob.id})).status).toBe(400);
    const cancelled=await request(server.app).post(`${base}/cancel`).set("Authorization",`Bearer ${alice}`).send(body);
    expect(cancelled.status).toBe(200);expect(cancelled.body.state).toBe("Cancelled");
    expect((await request(server.app).get(base).set("Authorization",`Bearer ${alice}`)).status).toBe(204);
    expect(storage.remove).not.toHaveBeenCalled();
  });
  it("rejects mismatched declarations, compressed bodies and invalid image bytes before provider writes",async()=>{
    await schedulingFixture(fixture);const bearer=await token(fixture.alice.id);
    for(const headers of [{"X-File-Extension":"jpg"},{"Content-Encoding":"gzip"},{}]){
      const rejected=await request(server.app).post(`${base}/upload`).set("Authorization",`Bearer ${bearer}`)
        .set("Content-Type","image/png").set("X-File-Extension","png").set("X-Photo-Operation-Id",operation()).set(headers).send(Buffer.alloc(5120));
      expect(rejected.status).toBe(400);
    }
    expect(storage.upload).not.toHaveBeenCalled();expect(await fixture.admin.studentProfilePhoto.count()).toBe(0);
  });

  it("limits simultaneous uploads and provides retry feedback without staging the excess request",async()=>{
    await schedulingFixture(fixture);const bearer=await token(fixture.alice.id);
    let release!:()=>void,entered!:()=>void;let count=0;
    const gate=new Promise<void>(resolve=>{release=resolve;});const both=new Promise<void>(resolve=>{entered=resolve;});
    pause=async()=>{if(++count===2) entered();await gate;};
    const first=upload(bearer).then(value=>value),second=upload(bearer).then(value=>value);
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      await Promise.race([both,new Promise<never>((_resolve,reject)=>{
        timer=setTimeout(()=>reject(new Error("Synthetic uploads did not reach the provider gate.")),8000);
      })]);
      const excess=await upload(bearer);
      expect(excess.status).toBe(429);expect(excess.headers["retry-after"]).toBe("2");
      expect(await fixture.admin.studentProfilePhoto.count()).toBe(2);
    }finally{if(timer) clearTimeout(timer);release();await Promise.allSettled([first,second]);}
    const results=await Promise.all([first,second]);expect(results.map(row=>row.status)).toEqual([200,200]);
    expect(storage.upload).toHaveBeenCalledTimes(2);
  },15000);
});
