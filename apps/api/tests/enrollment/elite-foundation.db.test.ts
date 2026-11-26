import {createHash,randomUUID} from "node:crypto";
import {afterAll,beforeAll,beforeEach,describe,expect,it} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";
import {checkEliteFoundationSecurity} from "../../scripts/helpers/elite-security.js";
import {createSession} from "../../src/modules/auth/session.service.js";
import {listAdminOffers,updateOfferFee} from "../../src/modules/enrollment/training-admin.service.js";

const fixture=createSecurityDatabase(); const rollback=new Error("Rollback synthetic Elite catalog review");
const offer=(code="EXPERIENCED_ELITE_NO_UNIFORM")=>({id:randomUUID(),code,purpose:"FIRST",studentType:"EXPERIENCED" as const,
  amountDueCentavos:399900,includesUniform:false,paidSessions:8,bonusSessions:2,classMinutes:60,enabled:false});
describe("Elite catalog security and configured terms",()=>{
  beforeAll(()=>fixture.connect());beforeEach(()=>fixture.reset());afterAll(()=>fixture.close());
  it("retains private grants and does not seed Elite offers",async()=>{
    await checkEliteFoundationSecurity(fixture.runtime);
    expect(await fixture.admin.trainingOffer.count({where:{code:{startsWith:"EXPERIENCED_ELITE"}}})).toBe(0);
    await expect(fixture.runtime.trainingOffer.create({data:offer()})).rejects.toThrow();
  });
  it("accepts reviewed first/renewal disabled catalog shapes",async()=>{
    await expect(fixture.admin.$transaction(async tx=>{
      await tx.trainingOffer.create({data:offer()});
      await tx.trainingOffer.create({data:{...offer("EXPERIENCED_ELITE_UNIFORM"),includesUniform:true,amountDueCentavos:600000}});
      await tx.trainingOffer.create({data:{...offer("EXPERIENCED_ELITE_RENEWAL"),purpose:"RENEWAL"}});
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it("permits configured Elite availability while retaining the reviewed product shape",async()=>{
    await expect(fixture.admin.$transaction(async tx=>{
      const row=await tx.trainingOffer.create({data:{...offer(),enabled:true}});
      expect(row).toMatchObject({enabled:true,classMinutes:60,studentType:"EXPERIENCED",includesUniform:false});
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it("initializes missing Elite defaults once without overwriting a configured disabled offer",async()=>{
    const token=(await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken;
    const digest=createHash("sha256").update(token).digest("hex");
    await expect(fixture.admin.$transaction(async tx=>{
      const configured=await tx.trainingOffer.create({data:{...offer(),amountDueCentavos:470000,version:3}});
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${digest})`;
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const first=await listAdminOffers(tx);
      expect(first.filter(row=>row.offerCode.startsWith("EXPERIENCED_ELITE"))).toEqual([
        expect.objectContaining({offerCode:"EXPERIENCED_ELITE_UNIFORM",amountDueCentavos:600000,classMinutes:60,enabled:true,version:1}),
        expect.objectContaining({id:configured.id,offerCode:"EXPERIENCED_ELITE_NO_UNIFORM",amountDueCentavos:470000,enabled:false,version:3}),
        expect.objectContaining({offerCode:"EXPERIENCED_ELITE_RENEWAL",amountDueCentavos:399900,classMinutes:60,enabled:true,version:1}),
      ]);
      expect(await listAdminOffers(tx)).toEqual(first);
      await tx.$executeRaw`RESET ROLE`;
      expect(await tx.trainingOffer.count()).toBe(9);
      expect(await tx.packageEntitlement.count()).toBe(0);
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it("enforces a restored catalog gate without rewriting existing fees",async()=>{
    await expect(fixture.admin.$transaction(async tx=>{
      await tx.$executeRaw`ALTER TABLE public.training_offers ADD CONSTRAINT elite_offer_rollout_closed CHECK(code NOT IN('EXPERIENCED_ELITE_UNIFORM','EXPERIENCED_ELITE_NO_UNIFORM','EXPERIENCED_ELITE_RENEWAL') OR NOT enabled)`;
      await tx.trainingOffer.create({data:{...offer(),enabled:true}});
    })).rejects.toThrow();
    expect(await fixture.admin.trainingOffer.count({where:{code:{startsWith:"EXPERIENCED_ELITE"}}})).toBe(0);
  });
  it("allows versioned Admin fees for disabled Elite offers without opening the catalog",async()=>{
    const token=(await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken;
    const digest=createHash("sha256").update(token).digest("hex");
    const studentToken=(await createSession(fixture.alice.id,{},fixture.runtime)).sessionToken;
    const studentDigest=createHash("sha256").update(studentToken).digest("hex");
    await expect(fixture.admin.$transaction(async tx=>{
      const rows=await Promise.all([
        tx.trainingOffer.create({data:offer()}),
        tx.trainingOffer.create({data:{...offer("EXPERIENCED_ELITE_UNIFORM"),includesUniform:true,amountDueCentavos:600000}}),
        tx.trainingOffer.create({data:{...offer("EXPERIENCED_ELITE_RENEWAL"),purpose:"RENEWAL"}}),
      ]);
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${digest})`;
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      const catalog=await listAdminOffers(tx);
      expect(catalog.filter(row=>row.offerCode.startsWith("EXPERIENCED_ELITE"))).toHaveLength(3);
      for(const row of rows){
        const revised=await updateOfferFee(tx,row.id,{expectedVersion:1,amountDueCentavos:450000,confirmed:true});
        expect(revised).toMatchObject({id:row.id,enabled:false,classMinutes:60,version:2,amountDueCentavos:450000});
        await expect(updateOfferFee(tx,row.id,{expectedVersion:1,amountDueCentavos:460000,confirmed:true})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
      }
      expect((await listAdminOffers(tx)).filter(row=>row.offerCode.startsWith("EXPERIENCED_ELITE"))).toEqual(
        expect.arrayContaining(rows.map(row=>expect.objectContaining({id:row.id,amountDueCentavos:450000,version:2,enabled:false}))),
      );
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${studentDigest})`;
      await expect(listAdminOffers(tx)).rejects.toMatchObject({code:"FORBIDDEN"});
      await expect(updateOfferFee(tx,rows[0]!.id,{expectedVersion:2,amountDueCentavos:460000,confirmed:true})).rejects.toMatchObject({code:"FORBIDDEN"});
      await tx.$executeRaw`RESET ROLE`;
      expect(await tx.auditLog.count({where:{action:"TRAINING_OFFER_FEE_UPDATED"}})).toBe(3);
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it.each([{classMinutes:90},{includesUniform:true},{studentType:"NEW_WHITE_BELT" as const},{purpose:"RENEWAL"}])("rejects unsupported Elite shape %j",async patch=>{
    await expect(fixture.admin.trainingOffer.create({data:{...offer(),...patch}})).rejects.toThrow();
    expect(await fixture.admin.trainingOffer.count({where:{code:{startsWith:"EXPERIENCED_ELITE"}}})).toBe(0);
  });
});
