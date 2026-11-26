import {createHash,randomUUID} from "node:crypto";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {payableEnrollmentFixture} from "./helpers.js";
import {submitPayment} from "../../src/modules/enrollment/enrollment.service.js";
import {decidePayment} from "../../src/modules/payments/payment.service.js";
import {verifyAuditChain} from "../../src/modules/audit/audit.service.js";
import {checkInitialBeltSecurity} from "../../scripts/helpers/initial-belt-security.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import type {DecideEnrollmentPaymentRequest,PaymentDestinationSnapshot} from "@oak/shared";

const fixture=createSecurityDatabase({concurrency:true});
const destination:PaymentDestinationSnapshot={mode:"synthetic",gcash:{payeeName:"Synthetic Fixture Payee",assetVersion:"a".repeat(64)},qrPh:{payeeName:"Synthetic Fixture Payee",assetVersion:"b".repeat(64)}};
const decision=(kind:"CONFIRM"|"REJECT"="CONFIRM"):DecideEnrollmentPaymentRequest=>({operationId:randomUUID(),expectedVersion:1,decision:kind,confirmed:true,
  ...(kind==="REJECT" ? {reason:"Synthetic rejected transfer"} : {})});
async function pending(experienced=false){
  const seed=await payableEnrollmentFixture(fixture,fixture.alice.id,experienced);
  const payment=await fixture.asUser(fixture.alice.id,tx=>submitPayment(tx,{operationId:randomUUID(),checkoutId:seed.checkout.id,receiptId:seed.checkout.id,
    method:"qr_ph",amountSentCentavos:seed.checkout.amountDueCentavos,reference:`INITIAL-${randomUUID()}`},destination));
  return {...seed,payment};
}
const decide=(id:string,input:DecideEnrollmentPaymentRequest)=>fixture.asUser(fixture.actor.id,tx=>decidePayment(tx,id,input));
const awards=()=>fixture.admin.$queryRaw<Array<{id:string;userId:string;enrollmentId:string;paymentId:string;actorId:string;awardedAt:Date}>>`SELECT * FROM public.initial_white_belt_awards`;
async function own(user=fixture.alice.id,target:string|null=null){
  return fixture.asUser(user,async tx=>{
    const [row]=await tx.$queryRaw<Array<{record:{studentId:string;currentBelt:string|null;initialWhiteBelt:{id:string;awardedAt:string}|null}}>>`SELECT public.oak_belt_record(${target}::uuid) AS record`;
    return row!.record;
  });
}
describe("initial White Belt from confirmed first Module 1 payment",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it("records one immutable source event with payment activation and replays without duplicates",async()=>{
    const seed=await pending(),input=decision();expect(await awards()).toEqual([]);
    expect(await own()).toMatchObject({currentBelt:null,initialWhiteBelt:null});
    const result=await decide(seed.payment.id,input),rows=await awards();expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({userId:fixture.alice.id,paymentId:seed.payment.id,actorId:fixture.actor.id});
    expect(rows[0]!.awardedAt.toISOString()).toBe(result.payment.decidedAt);
    expect(await own()).toMatchObject({currentBelt:"White Belt",initialWhiteBelt:{id:rows[0]!.id}});
    expect(await decide(seed.payment.id,input)).toEqual(result);expect(await awards()).toEqual(rows);
    expect(verifyAuditChain(await fixture.admin.auditLog.findMany({orderBy:{timestamp:"asc"}})).valid).toBe(true);
  });
  it("keeps pending/rejected payments without an initial award",async()=>{
    const seed=await pending();expect(await awards()).toEqual([]);await decide(seed.payment.id,decision("REJECT"));expect(await awards()).toEqual([]);
  });
  it("does not award Experienced first packages",async()=>{
    const seed=await pending(true);await decide(seed.payment.id,decision());expect(await awards()).toEqual([]);
    expect(await own()).toMatchObject({currentBelt:null,initialWhiteBelt:null});
  });
  it("rolls back the award with payment and enrollment on a later transaction failure",async()=>{
    const seed=await pending(),failure=new Error("Synthetic post-decision rollback");
    await expect(fixture.asUser(fixture.actor.id,async tx=>{await decidePayment(tx,seed.payment.id,decision());throw failure;})).rejects.toBe(failure);
    expect(await awards()).toEqual([]);expect(await fixture.admin.studentEnrollment.count()).toBe(0);
    expect((await fixture.admin.enrollmentPayment.findUniqueOrThrow({where:{id:seed.payment.id}})).status).toBe("PENDING");
    await decide(seed.payment.id,decision());expect(await awards()).toHaveLength(1);
  });
  it("coalesces concurrent confirmations into one award",async()=>{
    const seed=await pending(),input=decision();const replies=await Promise.all([decide(seed.payment.id,input),decide(seed.payment.id,input)]);
    expect(replies[0]).toEqual(replies[1]);expect(await awards()).toHaveLength(1);
  });
  it("keeps direct table access private and refuses another Student's belt selector",async()=>{
    await checkInitialBeltSecurity(fixture.runtime);
    const seed=await pending();await decide(seed.payment.id,decision());
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.initial_white_belt_awards`).rejects.toThrow();
    await expect(own(fixture.bob.id,fixture.alice.id)).rejects.toThrow();
    expect(await own(fixture.bob.id)).toMatchObject({studentId:fixture.bob.id,currentBelt:null,initialWhiteBelt:null});
    expect(await own(fixture.actor.id,fixture.alice.id)).toMatchObject({currentBelt:"White Belt"});
  });
  it("keeps a later Yellow Belt authoritative while preserving the initial award",async()=>{
    const seed=await pending();await decide(seed.payment.id,decision());const original=await awards();
    const enrollment=await fixture.admin.studentEnrollment.findUniqueOrThrow({where:{userId:fixture.alice.id}});
    const token=(await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken;
    const hash=createHash("sha256").update(token).digest("hex"),rollback=new Error("Rollback promotion projection fixture");
    await expect(fixture.admin.$transaction(async tx=>{
      const evaluation=randomUUID(),promotion=randomUUID();
      await tx.$executeRaw`INSERT INTO public.module_3_evaluations(id,"enrollmentId","userId","actorId","operationId",attempt,result)
        VALUES(${evaluation}::uuid,${enrollment.id}::uuid,${fixture.alice.id}::uuid,${fixture.actor.id}::uuid,${randomUUID()}::uuid,1,'Passed')`;
      await tx.$executeRaw`INSERT INTO public.yellow_belt_promotions(id,"enrollmentId","userId","actorId","operationId","evaluationId")
        VALUES(${promotion}::uuid,${enrollment.id}::uuid,${fixture.alice.id}::uuid,${fixture.actor.id}::uuid,${randomUUID()}::uuid,${evaluation}::uuid)`;
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${hash})`;
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const [row]=await tx.$queryRaw<Array<{record:{currentBelt:string;initialWhiteBelt:{id:string}}}>>`SELECT public.oak_belt_record(NULL::uuid) AS record`;
      expect(row?.record).toMatchObject({currentBelt:"Yellow Belt",initialWhiteBelt:{id:original[0]!.id}});
      throw rollback;
    })).rejects.toBe(rollback);
    expect(await awards()).toEqual(original);
  });
});
