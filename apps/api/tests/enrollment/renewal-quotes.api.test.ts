import request from "supertest";
import { randomUUID } from "node:crypto";
import { afterAll,afterEach,beforeAll,beforeEach,describe,expect,it } from "vitest";
import type { RenewalCheckout } from "@oak/shared";
import { createApp,type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";
const fixture=createSecurityDatabase(),helpers=renewalFoundationFixture(fixture);let server:AppRuntime;
const base="/api/v1/student/renewals";
function defaults(){for(const n of ["1","2","3"])fixture.ownEnrollmentOffer(`00700000-0000-4000-8000-00000000000${n}`);}
function own(q:RenewalCheckout){fixture.ownRenewalRecord("enrollment_checkouts",q.id);fixture.ownRenewalRecord("renewal_checkout_context",q.id);}
async function token(id:string){return (await createSession(id,{},fixture.runtime)).sessionToken;}
describe("mounted own renewal eligibility and quote HTTP",()=>{
 beforeAll(()=>fixture.connect());beforeEach(async()=>{await fixture.reset();server=createApp();});afterEach(()=>server.close());afterAll(async()=>{await prisma.$disconnect();await fixture.close();});
 it("requires Student authority and rejects owner/price/module/credit query and body overrides",async()=>{
  await helpers.source(false,new Date(Date.now()-60*86400000));defaults();const student=await token(fixture.alice.id),admin=await token(fixture.actor.id);
  expect((await request(server.app).get(`${base}/eligibility`)).status).toBe(401);
  expect((await request(server.app).get(`${base}/eligibility`).set("Authorization",`Bearer ${admin}`)).status).toBe(403);
  expect((await request(server.app).get(`${base}/eligibility?studentId=${fixture.bob.id}`).set("Authorization",`Bearer ${student}`)).status).toBe(400);
  const state=await request(server.app).get(`${base}/eligibility`).set("Authorization",`Bearer ${student}`);expect(state.status).toBe(200);expect(state.headers["cache-control"]).toBe("no-store");
  const input={operationId:randomUUID(),offerId:state.body.offers[0].id,offerVersion:state.body.offers[0].version,expectedCurrentPackageVersion:1,expectedProgressVersion:1,frequency:2,availability:"weekday"};
  for(const patch of [{userId:fixture.bob.id},{amountDueCentavos:1},{module:2},{estimatedMedicalCredits:100}]){
   expect((await request(server.app).post(`${base}/checkout`).set("Authorization",`Bearer ${student}`).send({...input,...patch})).status).toBe(400);
  }
  expect((await request(server.app).post(`${base}/checkout`).set("Authorization",`Bearer ${admin}`).send(input)).status).toBe(403);
  expect(await fixture.admin.renewalCheckoutContext.count()).toBe(0);
 });
 it("creates a frozen own quote, recovers only the original actor result and rejects incomplete payment intent",async()=>{
  await helpers.source(false,new Date(Date.now()-60*86400000));defaults();const student=await token(fixture.alice.id),bob=await token(fixture.bob.id);
  const state=await request(server.app).get(`${base}/eligibility`).set("Authorization",`Bearer ${student}`);expect(state.status).toBe(200);
  const input={operationId:randomUUID(),offerId:state.body.offers[0].id,offerVersion:state.body.offers[0].version,expectedCurrentPackageVersion:1,expectedProgressVersion:1,frequency:2,availability:"weekday"};
  const saved=await request(server.app).post(`${base}/checkout`).set("Authorization",`Bearer ${student}`).send(input);expect(saved.status).toBe(200);own(saved.body.checkout);
  expect(saved.headers["cache-control"]).toBe("no-store");expect(saved.body).toMatchObject({studentId:fixture.alice.id,checkout:{purpose:"RENEWAL",module:1,estimatedMedicalCredits:0,offer:{amountDueCentavos:399900}}});
  const replay=await request(server.app).post(`${base}/checkout`).set("Authorization",`Bearer ${student}`).send(input);expect(replay.status).toBe(200);expect(replay.body).toEqual(saved.body);
  const found=await request(server.app).get(`${base}/operations/${input.operationId}`).set("Authorization",`Bearer ${student}`);expect(found.status).toBe(200);expect(found.body).toEqual({found:true,result:{kind:"Checkout",receipt:saved.body.checkout}});
  expect((await request(server.app).get(`${base}/operations/${input.operationId}`).set("Authorization",`Bearer ${bob}`)).body).toEqual({found:false});
  expect(await fixture.admin.enrollmentPayment.count({where:{purpose:"RENEWAL"}})).toBe(0);expect(await fixture.admin.renewalActivation.count()).toBe(0);expect(await fixture.admin.medicalCreditRedemption.count()).toBe(0);
  expect((await request(server.app).post(`${base}/${saved.body.checkout.id}/payment`).set("Authorization",`Bearer ${student}`).send({})).status).toBe(400);
 });
});
