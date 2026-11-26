import {randomUUID} from "node:crypto";
import request from "supertest";
import {afterAll,afterEach,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createApp,type AppRuntime} from "../../src/app.js";
import {prisma} from "../../src/lib/prisma.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {createSecurityDatabase} from "../helpers/db.js";
import {payableEnrollmentFixture} from "./helpers.js";
import {submitPayment} from "../../src/modules/enrollment/enrollment.service.js";
import {decidePayment} from "../../src/modules/payments/payment.service.js";
import type {PaymentDestinationSnapshot} from "@oak/shared";
const fixture=createSecurityDatabase();let server:AppRuntime;
const tokenFor=async(user:string)=>(await createSession(user,{},fixture.runtime)).sessionToken;
const destination:PaymentDestinationSnapshot={mode:"synthetic",gcash:{payeeName:"Synthetic Fixture Payee",assetVersion:"a".repeat(64)},qrPh:{payeeName:"Synthetic Fixture Payee",assetVersion:"b".repeat(64)}};
describe("private own belt HTTP boundary",()=>{
  beforeAll(()=>fixture.connect());beforeEach(async()=>{await fixture.reset();server=createApp();});
  afterEach(()=>server.close());afterAll(async()=>{await prisma.$disconnect();await fixture.close();});
  it("returns a successful empty record without inventing an initial belt",async()=>{
    const result=await request(server.app).get("/api/v1/student/profile/belts").set("Authorization",`Bearer ${await tokenFor(fixture.alice.id)}`);
    expect(result.status).toBe(200);expect(result.body).toEqual({studentId:fixture.alice.id,currentBelt:null,initialWhiteBelt:null,promotion:null});
    expect(result.headers["cache-control"]).toBe("no-store");
  });
  it("exposes the persisted own initial award only after real payment confirmation",async()=>{
    const seed=await payableEnrollmentFixture(fixture,fixture.alice.id),token=await tokenFor(fixture.alice.id);
    const payment=await fixture.asUser(fixture.alice.id,tx=>submitPayment(tx,{operationId:randomUUID(),checkoutId:seed.checkout.id,receiptId:seed.checkout.id,
      method:"qr_ph",amountSentCentavos:649900,reference:`BELT-HTTP-${randomUUID()}`},destination));
    const get=()=>request(server.app).get("/api/v1/student/profile/belts").set("Authorization",`Bearer ${token}`);
    expect((await get()).body.initialWhiteBelt).toBeNull();
    await fixture.asUser(fixture.actor.id,tx=>decidePayment(tx,payment.id,{operationId:randomUUID(),expectedVersion:1,decision:"CONFIRM",confirmed:true}));
    const saved=await get();expect(saved.status).toBe(200);expect(saved.body).toMatchObject({studentId:fixture.alice.id,currentBelt:"White Belt",initialWhiteBelt:{id:expect.any(String),awardedAt:expect.any(String)}});
    expect(Object.keys(saved.body.initialWhiteBelt).sort()).toEqual(["awardedAt","id"]);
    expect(saved.body.initialWhiteBelt.awardedAt).toBe(new Date(saved.body.initialWhiteBelt.awardedAt).toISOString());
    expect(JSON.stringify(saved.body)).not.toMatch(/paymentId|enrollmentId|actorId|operationId|password|token|payloadHash/);
    const bob=await request(server.app).get("/api/v1/student/profile/belts").set("Authorization",`Bearer ${await tokenFor(fixture.bob.id)}`);
    expect(bob.body.initialWhiteBelt).toBeNull();expect(bob.body.studentId).toBe(fixture.bob.id);
  });
  it("rejects missing/Admin authentication and foreign-owner query selectors",async()=>{
    expect((await request(server.app).get("/api/v1/student/profile/belts")).status).toBe(401);
    expect((await request(server.app).get("/api/v1/student/profile/belts").set("Authorization",`Bearer ${await tokenFor(fixture.actor.id)}`)).status).toBe(403);
    const result=await request(server.app).get(`/api/v1/student/profile/belts?studentId=${fixture.bob.id}`).set("Authorization",`Bearer ${await tokenFor(fixture.alice.id)}`);
    expect(result.status).toBe(400);
  });
});
