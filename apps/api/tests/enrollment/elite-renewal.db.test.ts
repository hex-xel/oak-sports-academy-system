import {createHash,randomUUID} from "node:crypto";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import type {Prisma} from "@prisma/client";
import {createSecurityDatabase} from "../helpers/db.js";
import {renewalFoundationFixture} from "./renewal-foundation.helpers.js";
import {readyReceiptFixture} from "./helpers.js";
import {medicalRedemptionFixture} from "./medical-redemption-foundation.helpers.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {createRenewalCheckout,decideRenewalPayment,getRenewalDecisionPreview,getRenewalEligibility,recoverRenewalCheckout,submitRenewalPayment} from "../../src/modules/enrollment/renewal.service.js";
const fixture=createSecurityDatabase();const rollback=new Error("Rollback isolated Elite renewal review");
const destination={mode:"synthetic" as const,gcash:{payeeName:"Synthetic Renewal Payee",assetVersion:"a".repeat(64)},qrPh:{payeeName:"Synthetic Renewal Payee",assetVersion:"b".repeat(64)}};
async function context(tx:Prisma.TransactionClient,hash:string){await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${hash})`;}
describe("Elite renewal choices and one-current-package switching",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it.each([{initialElite:false,targetElite:true},{initialElite:true,targetElite:false},{initialElite:true,targetElite:true}])("quotes and confirms renewal (Elite $initialElite → $targetElite)",async({initialElite,targetElite})=>{
    const studentHash=createHash("sha256").update((await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken).digest("hex");
    const adminHash=createHash("sha256").update((await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken).digest("hex");
    await expect(fixture.admin.$transaction(async tx=>{
      await tx.$executeRaw`ALTER TABLE public.training_offers DROP CONSTRAINT IF EXISTS elite_offer_rollout_closed`;
      const local={...fixture,admin:tx as unknown as typeof fixture.admin};
      const source=await renewalFoundationFixture(local).source(true,new Date(Date.now()-60*86_400_000),initialElite);
      await tx.trainingOffer.create({data:{id:randomUUID(),code:"EXPERIENCED_ELITE_RENEWAL",purpose:"RENEWAL",studentType:"EXPERIENCED",amountDueCentavos:399900,includesUniform:false,classMinutes:60}});
      const original=await tx.enrollmentCheckout.findUniqueOrThrow({where:{id:source.checkoutId}});
      await context(tx,studentHash);await tx.$executeRaw`SET LOCAL ROLE oak_api_test`;
      const state=await getRenewalEligibility(tx);
      expect(state.eligibility.eligible).toBe(true);expect(state.offers.map(o=>o.code)).toEqual(["EXPERIENCED_GROUP_RENEWAL","EXPERIENCED_ELITE_RENEWAL"]);
      const selected=state.offers.find(o=>o.code===(targetElite ? "EXPERIENCED_ELITE_RENEWAL" : "EXPERIENCED_GROUP_RENEWAL"))!;
      const input={operationId:randomUUID(),offerId:selected.id,offerVersion:selected.version,expectedCurrentPackageVersion:state.currentPackageVersion!,expectedProgressVersion:state.progressVersion,frequency:3 as const,availability:"weekend" as const,program:"poomsae" as const};
      const quote=await createRenewalCheckout(tx,input,destination);
      const alternative=state.offers.find(o=>o.id!==selected.id)!;
      const competing=await createRenewalCheckout(tx,{...input,operationId:randomUUID(),offerId:alternative.id,offerVersion:alternative.version},destination);
      expect(quote.offer.code).toBe(selected.code);expect(quote.module).toBeNull();expect(await createRenewalCheckout(tx,input,null)).toEqual(quote);
      await expect(createRenewalCheckout(tx,{...input,frequency:2},destination)).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
      await tx.$executeRaw`RESET ROLE`;
      const frozen=await tx.enrollmentCheckout.findUniqueOrThrow({where:{id:quote.id}});
      expect(frozen.classMinutes).toBe(targetElite ? 60 : 90);
      await tx.trainingOffer.update({where:{id:selected.id},data:{amountDueCentavos:409900,version:selected.version+1}});
      await readyReceiptFixture(local,quote.id);
      await readyReceiptFixture(local,competing.id);
      await tx.$executeRaw`SET LOCAL ROLE oak_api_test`;
      expect(await recoverRenewalCheckout(tx,input.operationId)).toEqual(quote);
      const claim={operationId:randomUUID(),checkoutId:quote.id,receiptId:quote.id,method:"qr_ph",amountSentCentavos:399900,reference:`SYNTHETIC-ELITE-RENEW-${randomUUID()}`};
      const payment=await submitRenewalPayment(tx,claim,destination);expect(payment.status).toBe("Pending");
      expect((await getRenewalEligibility(tx)).currentPackage?.id).toBe(source.grantId);
      await context(tx,adminHash);const preview=await getRenewalDecisionPreview(tx,payment.id);
      expect(preview.canConfirm).toBe(true);expect(preview.checkout.offer.code).toBe(selected.code);
      const decision={operationId:randomUUID(),expectedVersion:1,decision:"CONFIRM",confirmed:true};
      const result=await decideRenewalPayment(tx,payment.id,decision);expect(await decideRenewalPayment(tx,payment.id,decision)).toEqual(result);
      expect(result.decision).toBe("CONFIRM");
      await tx.$executeRaw`RESET ROLE`;
      expect(await tx.renewalActivation.count()).toBe(1);expect(await tx.packageEntitlement.count()).toBe(2);
      expect(await tx.enrollmentCurrentPackage.count()).toBe(1);
      expect(await tx.enrollmentCheckout.findUniqueOrThrow({where:{id:source.checkoutId}})).toEqual(original);
      await tx.$executeRaw`SET LOCAL ROLE oak_api_test`;await context(tx,studentHash);
      const next=await getRenewalEligibility(tx);expect(next.currentPackage?.cycle).toBe(1);expect(next.eligibility.eligible).toBe(false);
      const [paid]=await tx.$queryRaw<Array<{value:{offerCode:string}}>>`SELECT public.oak_current_paid_package() AS value`;
      expect(paid?.value.offerCode).toBe(selected.code);
      await expect(submitRenewalPayment(tx,{...claim,operationId:randomUUID(),checkoutId:competing.id,receiptId:competing.id,reference:`SYNTHETIC-STALE-${randomUUID()}`},destination)).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
      await expect(createRenewalCheckout(tx,{...input,operationId:randomUUID(),expectedCurrentPackageVersion:next.currentPackageVersion!},destination)).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
      await tx.$executeRaw`RESET ROLE`;await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;throw rollback;
    })).rejects.toBe(rollback);
  });
  it("does not offer or quote disabled Elite and refuses switching an active package",async()=>{
    const token=(await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken;const hash=createHash("sha256").update(token).digest("hex");
    await expect(fixture.admin.$transaction(async tx=>{
      const source=await renewalFoundationFixture({...fixture,admin:tx as unknown as typeof fixture.admin}).source(true);
      const elite=await tx.trainingOffer.create({data:{id:randomUUID(),code:"EXPERIENCED_ELITE_RENEWAL",purpose:"RENEWAL",studentType:"EXPERIENCED",amountDueCentavos:399900,includesUniform:false,classMinutes:60,enabled:false}});
      await context(tx,hash);const state=await getRenewalEligibility(tx);
      expect(state.offers.map(o=>o.code)).toEqual(["EXPERIENCED_GROUP_RENEWAL"]);expect(state.eligibility.eligible).toBe(false);
      await expect(createRenewalCheckout(tx,{operationId:randomUUID(),offerId:elite.id,offerVersion:1,expectedCurrentPackageVersion:1,expectedProgressVersion:1,frequency:2,availability:"weekday",program:"mixed"},destination)).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
      expect((await tx.enrollmentCurrentPackage.findUniqueOrThrow({where:{enrollmentId:source.enrollmentId}})).entitlementId).toBe(source.grantId);throw rollback;
    })).rejects.toBe(rollback);
  });
  it("does not expose or quote an enabled Elite renewal for a Newly White Belt",async()=>{
    const hash=createHash("sha256").update((await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken).digest("hex");
    await expect(fixture.admin.$transaction(async tx=>{
      await tx.$executeRaw`ALTER TABLE public.training_offers DROP CONSTRAINT IF EXISTS elite_offer_rollout_closed`;
      await renewalFoundationFixture({...fixture,admin:tx as unknown as typeof fixture.admin}).source(false,new Date(Date.now()-60*86_400_000));
      const elite=await tx.trainingOffer.create({data:{id:randomUUID(),code:"EXPERIENCED_ELITE_RENEWAL",purpose:"RENEWAL",studentType:"EXPERIENCED",amountDueCentavos:399900,includesUniform:false,classMinutes:60}});
      await context(tx,hash);await tx.$executeRaw`SET LOCAL ROLE oak_api_test`;
      expect((await getRenewalEligibility(tx)).offers.map(o=>o.code)).toEqual(["MODULE_1_GROUP_RENEWAL"]);
      await expect(createRenewalCheckout(tx,{operationId:randomUUID(),offerId:elite.id,offerVersion:1,expectedCurrentPackageVersion:1,expectedProgressVersion:1,frequency:2,availability:"weekday"},destination)).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
      await tx.$executeRaw`RESET ROLE`;expect(await tx.renewalCheckoutContext.count()).toBe(0);throw rollback;
    })).rejects.toBe(rollback);
  });
  it("rejects an Elite renewal without replacing the predecessor or redeeming credits",async()=>{
    const studentHash=createHash("sha256").update((await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken).digest("hex");
    const adminHash=createHash("sha256").update((await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken).digest("hex");
    await expect(fixture.admin.$transaction(async tx=>{
      await tx.$executeRaw`ALTER TABLE public.training_offers DROP CONSTRAINT IF EXISTS elite_offer_rollout_closed`;
      const local={...fixture,admin:tx as unknown as typeof fixture.admin};const source=await renewalFoundationFixture(local).source(true,new Date(Date.now()-60*86_400_000));
      const elite=await tx.trainingOffer.create({data:{id:randomUUID(),code:"EXPERIENCED_ELITE_RENEWAL",purpose:"RENEWAL",studentType:"EXPERIENCED",amountDueCentavos:399900,includesUniform:false,classMinutes:60}});
      await context(tx,studentHash);
      const quote=await createRenewalCheckout(tx,{operationId:randomUUID(),offerId:elite.id,offerVersion:1,expectedCurrentPackageVersion:1,expectedProgressVersion:1,frequency:2,availability:"weekday",program:"mixed"},destination);
      await readyReceiptFixture(local,quote.id);
      const payment=await submitRenewalPayment(tx,{operationId:randomUUID(),checkoutId:quote.id,receiptId:quote.id,method:"qr_ph",amountSentCentavos:399900,reference:`SYNTHETIC-REJECT-${randomUUID()}`},destination);
      await context(tx,adminHash);const input={operationId:randomUUID(),expectedVersion:1,decision:"REJECT",confirmed:true,reason:"Synthetic transfer not verified"};
      const result=await decideRenewalPayment(tx,payment.id,input);expect(result).toMatchObject({decision:"REJECT",activation:null});expect(await decideRenewalPayment(tx,payment.id,input)).toEqual(result);
      expect((await tx.enrollmentCurrentPackage.findUniqueOrThrow({where:{enrollmentId:source.enrollmentId}})).entitlementId).toBe(source.grantId);
      expect(await tx.packageEntitlement.count()).toBe(1);expect(await tx.renewalActivation.count()).toBe(0);expect(await tx.medicalCreditRedemption.count()).toBe(0);expect(await tx.paymentOutcome.count()).toBe(1);
      await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;throw rollback;
    })).rejects.toBe(rollback);
  });
  it("redeems an approved historical Group medical credit once into the confirmed Elite renewal",async()=>{
    const studentHash=createHash("sha256").update((await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken).digest("hex");
    const adminHash=createHash("sha256").update((await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken).digest("hex");
    await expect(fixture.admin.$transaction(async tx=>{
      await tx.$executeRaw`ALTER TABLE public.training_offers DROP CONSTRAINT IF EXISTS elite_offer_rollout_closed`;
      const local={...fixture,admin:tx as unknown as typeof fixture.admin};const source=await renewalFoundationFixture(local).source(true,new Date(Date.now()-60*86_400_000));
      const grant=await tx.packageEntitlement.findUniqueOrThrow({where:{id:source.grantId}});
      const band=await tx.schedulingAgeBand.create({data:{id:randomUUID(),code:"AGE_16_PLUS",minAge:16,maxAge:null}});
      const coach=await tx.schedulingCoach.create({data:{id:randomUUID(),displayName:"Synthetic medical coach",createdById:fixture.actor.id}});
      const area=await tx.trainingArea.create({data:{id:randomUUID(),displayName:"Synthetic medical area",createdById:fixture.actor.id}});
      const starts=new Date(grant.startsAt.getTime()+86_400_000);
      // Privileged rollback-only source: an elapsed Experienced Group class in its original paid month.
      const session=await tx.groupTrainingSession.create({data:{id:randomUUID(),ageBandId:band.id,ageBandVersion:1,coachId:coach.id,areaId:area.id,studentType:"EXPERIENCED",program:"mixed",
        startsAt:starts,endsAt:new Date(starts.getTime()+90*60_000),state:"PUBLISHED",publishedAt:grant.startsAt,displaySnapshot:{coachName:coach.displayName,areaName:area.displayName},createdById:fixture.actor.id,updatedById:fixture.actor.id}});
      const assignment=await tx.sessionAssignment.create({data:{id:randomUUID(),sessionId:session.id,studentId:fixture.alice.id,entitlementId:grant.id,
        eligibilitySnapshot:{syntheticFixture:true,age:20,bandVersion:1},createdById:fixture.actor.id,publishedAt:grant.startsAt}});
      const credit=await medicalRedemptionFixture(local).availableCredit(tx,{aliceGrant:grant,alice:assignment,session});
      const original=await tx.packageEntitlement.findUniqueOrThrow({where:{id:source.grantId}});
      const elite=await tx.trainingOffer.create({data:{id:randomUUID(),code:"EXPERIENCED_ELITE_RENEWAL",purpose:"RENEWAL",studentType:"EXPERIENCED",amountDueCentavos:399900,includesUniform:false,classMinutes:60}});
      await context(tx,studentHash);await tx.$executeRaw`SET LOCAL ROLE oak_api_test`;
      const state=await getRenewalEligibility(tx);expect(state.availableMedicalCredits).toBe(1);
      const quote=await createRenewalCheckout(tx,{operationId:randomUUID(),offerId:elite.id,offerVersion:1,expectedCurrentPackageVersion:1,expectedProgressVersion:1,frequency:2,availability:"weekday",program:"mixed"},destination);
      expect(quote.estimatedMedicalCredits).toBe(1);
      await tx.$executeRaw`RESET ROLE`;await readyReceiptFixture(local,quote.id);await tx.$executeRaw`SET LOCAL ROLE oak_api_test`;
      const payment=await submitRenewalPayment(tx,{operationId:randomUUID(),checkoutId:quote.id,receiptId:quote.id,method:"qr_ph",amountSentCentavos:399900,reference:`SYNTHETIC-CREDIT-${randomUUID()}`},destination);
      await context(tx,adminHash);const input={operationId:randomUUID(),expectedVersion:1,decision:"CONFIRM",confirmed:true};
      const result=await decideRenewalPayment(tx,payment.id,input);
      expect(result).toMatchObject({decision:"CONFIRM",activation:{package:{baseSessions:10,redeemedMedicalSessions:1,totalSessions:11,remainingSessions:11}}});
      expect(await decideRenewalPayment(tx,payment.id,input)).toEqual(result);
      await tx.$executeRaw`RESET ROLE`;
      expect(await tx.medicalCreditRedemption.count()).toBe(1);
      expect(await tx.medicalCarryCredit.findUniqueOrThrow({where:{id:credit.id}})).toMatchObject({state:"REDEEMED",version:2});
      expect(await tx.packageEntitlement.findUniqueOrThrow({where:{id:source.grantId}})).toEqual(original);
      await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;throw rollback;
    })).rejects.toBe(rollback);
  });
});
