import { createHash,randomUUID } from "node:crypto";
import { afterAll,beforeAll,beforeEach,describe,expect,it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { enrollmentFixture,readyReceiptFixture } from "./helpers.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createCheckout,listOffers,submitPayment } from "../../src/modules/enrollment/enrollment.service.js";
import { decidePayment } from "../../src/modules/payments/payment.service.js";

const fixture=createSecurityDatabase();const rollback=new Error("Rollback isolated Elite checkout review");
const destination={mode:"synthetic" as const,gcash:{payeeName:"Synthetic Payee",assetVersion:"a".repeat(64)},qrPh:{payeeName:"Synthetic Payee",assetVersion:"b".repeat(64)}};
describe("Elite immutable first checkout terms behind rollout gate",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it.each([true,false])("freezes the one-hour Experienced terms and preserves replay after fee revision (uniform %s)",async uniform=>{
    await enrollmentFixture(fixture,fixture.alice.id,true);
    const token=(await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken;
    await expect(fixture.admin.$transaction(async tx=>{
      // The rollout gate is removed only inside this rollback-only transaction, never on the test/development catalog.
      await tx.$executeRaw`ALTER TABLE public.training_offers DROP CONSTRAINT IF EXISTS elite_offer_rollout_closed`;
      const offer=await tx.trainingOffer.create({data:{id:randomUUID(),code:uniform ? "EXPERIENCED_ELITE_UNIFORM" : "EXPERIENCED_ELITE_NO_UNIFORM",
        studentType:"EXPERIENCED",amountDueCentavos:uniform ? 600000 : 399900,includesUniform:uniform,classMinutes:60}});
      const digest=createHash("sha256").update(token).digest("hex");await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${digest})`;
      await tx.$executeRaw`SET LOCAL ROLE oak_api_test`;
      const input={operationId:randomUUID(),offerId:offer.id,offerVersion:1,frequency:2 as const,availability:"weekday" as const,program:"poomsae" as const};
      const frozen=await createCheckout(tx,input,destination);
      expect(frozen).toMatchObject({offerCode:offer.code,classMinutes:60,studentType:"experienced",includesUniform:uniform,amountDueCentavos:offer.amountDueCentavos,paidSessions:8,bonusSessions:2,program:"poomsae"});
      await tx.$executeRaw`RESET ROLE`;
      await tx.trainingOffer.update({where:{id:offer.id},data:{amountDueCentavos:offer.amountDueCentavos+10000,version:2}});
      await tx.$executeRaw`SET LOCAL ROLE oak_api_test`;
      expect(await createCheckout(tx,input,destination)).toEqual(frozen);
      await expect(createCheckout(tx,{...input,frequency:3},destination)).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
      await tx.$executeRaw`RESET ROLE`;
      expect(await tx.packageEntitlement.count()).toBe(0);expect(await tx.enrollmentPayment.count()).toBe(0);
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it("keeps disabled Elite unquotable and absent from Student catalog",async()=>{
    const source=await enrollmentFixture(fixture,fixture.alice.id,true);
    await expect(fixture.admin.$transaction(async tx=>{
      const offer=await tx.trainingOffer.create({data:{id:randomUUID(),code:"EXPERIENCED_ELITE_NO_UNIFORM",studentType:"EXPERIENCED",amountDueCentavos:399900,includesUniform:false,classMinutes:60,enabled:false}});
      const token=(await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken;
      const digest=createHash("sha256").update(token).digest("hex");await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${digest})`;
      const rows=await tx.$queryRaw<Array<{outcome:string}>>`SELECT * FROM public.oak_enrollment_checkout(${randomUUID()}::uuid,${offer.id}::uuid,1,2,'weekday','kyorugi',${JSON.stringify(destination)}::jsonb)`;
      expect(rows[0]?.outcome).toBe("CONFLICT");
      expect((await listOffers(tx)).some(row=>row.id===offer.id)).toBe(false);
      expect((await tx.enrollmentCheckout.findUniqueOrThrow({where:{id:source.checkout.id}})).classMinutes).toBe(90);
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it("denies a Newly White Belt's forged Elite offer even if the offer is otherwise enabled",async()=>{
    await enrollmentFixture(fixture,fixture.alice.id);
    const token=(await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken;
    await expect(fixture.admin.$transaction(async tx=>{
      await tx.$executeRaw`ALTER TABLE public.training_offers DROP CONSTRAINT IF EXISTS elite_offer_rollout_closed`;
      const offer=await tx.trainingOffer.create({data:{id:randomUUID(),code:"EXPERIENCED_ELITE_NO_UNIFORM",studentType:"EXPERIENCED",amountDueCentavos:399900,includesUniform:false,classMinutes:60}});
      const digest=createHash("sha256").update(token).digest("hex");await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${digest})`;
      await expect(createCheckout(tx,{operationId:randomUUID(),offerId:offer.id,offerVersion:1,frequency:2,availability:"weekday",program:"mixed"},destination)).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it.each(["CONFIRM","REJECT"] as const)("reuses exact-amount private receipt review with an atomic %s decision",async decision=>{
    await enrollmentFixture(fixture,fixture.alice.id,true);
    const studentToken=(await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken;
    const adminToken=(await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken;
    const studentHash=createHash("sha256").update(studentToken).digest("hex"),adminHash=createHash("sha256").update(adminToken).digest("hex");
    await expect(fixture.admin.$transaction(async tx=>{
      await tx.$executeRaw`ALTER TABLE public.training_offers DROP CONSTRAINT IF EXISTS elite_offer_rollout_closed`;
      const offer=await tx.trainingOffer.create({data:{id:randomUUID(),code:"EXPERIENCED_ELITE_NO_UNIFORM",studentType:"EXPERIENCED",amountDueCentavos:399900,includesUniform:false,classMinutes:60}});
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${studentHash})`;await tx.$executeRaw`SET LOCAL ROLE oak_api_test`;
      const checkout=await createCheckout(tx,{operationId:randomUUID(),offerId:offer.id,offerVersion:1,frequency:3,availability:"weekend",program:"kyorugi"},destination);
      await tx.$executeRaw`RESET ROLE`;
      await readyReceiptFixture({...fixture,admin:tx as unknown as typeof fixture.admin},checkout.id);
      await tx.$executeRaw`SET LOCAL ROLE oak_api_test`;
      const claim={operationId:randomUUID(),checkoutId:checkout.id,receiptId:checkout.id,method:"qr_ph" as const,amountSentCentavos:399900,reference:`SYNTHETIC-ELITE-${randomUUID()}`};
      await expect(submitPayment(tx,{...claim,amountSentCentavos:399899},destination)).rejects.toMatchObject({code:"PAYMENT_AMOUNT_MISMATCH"});
      const payment=await submitPayment(tx,claim,destination);
      expect(payment.status).toBe("Pending");expect(await submitPayment(tx,claim,destination)).toEqual(payment);
      const input={operationId:randomUUID(),expectedVersion:1,decision,confirmed:true as const,...(decision==="REJECT" ? {reason:"Synthetic transfer not verified"} : {})};
      await expect(decidePayment(tx,payment.id,input)).rejects.toMatchObject({code:"FORBIDDEN"});
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${adminHash})`;
      const result=await decidePayment(tx,payment.id,input);
      expect(result).toMatchObject({checkout:{offerCode:offer.code,classMinutes:60},payment:{status:decision==="CONFIRM" ? "Confirmed" : "Rejected"}});
      expect(await decidePayment(tx,payment.id,input)).toEqual(result);
      await tx.$executeRaw`RESET ROLE`;
      expect(await tx.packageEntitlement.count()).toBe(decision==="CONFIRM" ? 1 : 0);
      expect(await tx.paymentOutcome.count()).toBe(1);
      if(decision==="CONFIRM")expect(await tx.packageEntitlement.findFirst()).toMatchObject({totalSessions:10,usedSessions:0});
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
