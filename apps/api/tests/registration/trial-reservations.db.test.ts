import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createRegistrationDatabase } from "./helpers.js";
import { withRegistration } from "../../src/modules/registration/capability.js";

const fixture = createRegistrationDatabase();
let slot: string;
const start = new Date(Date.now() + 7 * 86_400_000);
const end = new Date(start.getTime() + 90 * 60_000);

function reserve(tx: Prisma.TransactionClient, version = 1) {
  return tx.$queryRaw<Array<{ outcome: string }>>`
    SELECT * FROM public.oak_registration_reserve_trial(${slot}::uuid,${version}::integer)
  `;
}

describe("trial slot reservation boundary", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => {
    await fixture.reset();
    slot = randomUUID();
    await fixture.admin.$executeRaw`
      INSERT INTO public.trial_slots(id,starts_at,ends_at,capacity) VALUES(${slot}::uuid,${start},${end},1)
    `;
    await fixture.verifyAlice();
    await fixture.admin.$transaction(async tx => {
      await tx.user.update({ where: { id: fixture.bob.id }, data: { emailVerifiedAt: new Date() } });
      await tx.emailVerificationChallenge.update({ where: { applicationId: fixture.bobApplication }, data: { consumedAt: new Date() } });
      await tx.registrationCapability.update({ where: { tokenHash: fixture.bobProof.tokenHash }, data: { verifiedAt: new Date() } });
      for (const id of [fixture.aliceApplication, fixture.bobApplication]) {
        await tx.registrationApplication.update({ where: { id }, data: {
          stage: "SUBMITTED", submittedAt: new Date(), submitOperationId: randomUUID(), submissionHash: "a".repeat(64),
        } });
      }
    });
  });
  afterEach(async () => {
    await fixture.admin.$executeRaw`DELETE FROM public.registration_trial_choices WHERE slot_id=${slot}::uuid`;
    await fixture.admin.$executeRaw`DELETE FROM public.trial_slots WHERE id=${slot}::uuid`;
  });
  afterAll(() => fixture.close());

  it("atomically schedules a new choice and replays without another assessment/version",async()=>{
    const schedule=()=>fixture.asAlice(true,tx=>tx.$queryRaw`SELECT * FROM public.oak_registration_schedule_trial(${slot}::uuid,1)`);
    expect(await schedule()).toEqual([{outcome:"OK"}]);
    const assessment=await fixture.admin.trialAssessment.findUniqueOrThrow({where:{applicationId:fixture.aliceApplication}});
    const application=await fixture.admin.registrationApplication.findUniqueOrThrow({where:{id:fixture.aliceApplication}});
    expect(application.status).toBe("FREE_TRIAL_SCHEDULED");
    expect(assessment).toMatchObject({startsAt:start,endsAt:end,capacity:1,scheduledBy:fixture.alice.id,operationId:application.submitOperationId});
    expect(await schedule()).toEqual([{outcome:"OK"}]);
    expect(await fixture.admin.trialAssessment.findUniqueOrThrow({where:{applicationId:fixture.aliceApplication}})).toEqual(assessment);
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({where:{id:fixture.aliceApplication}})).version).toBe(application.version);
    expect((await fixture.admin.registrationTrialChoice.findUniqueOrThrow({where:{applicationId:fixture.aliceApplication}})).automaticallyScheduled).toBe(true);
  });
  it("does not silently schedule an existing legacy reservation",async()=>{
    await fixture.asAlice(true,tx=>reserve(tx));
    expect(await fixture.asAlice(true,tx=>tx.$queryRaw`SELECT * FROM public.oak_registration_schedule_trial(${slot}::uuid,1)`)).toEqual([{outcome:"LEGACY"}]);
    expect(await fixture.admin.trialAssessment.count({where:{applicationId:fixture.aliceApplication}})).toBe(0);
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({where:{id:fixture.aliceApplication}})).status).toBe("NEW");
  });
  it("rolls back the choice and assessment with the enclosing submission",async()=>{
    const failure=new Error("Synthetic scheduling rollback");
    await expect(fixture.asAlice(true,async tx=>{
      expect(await tx.$queryRaw`SELECT * FROM public.oak_registration_schedule_trial(${slot}::uuid,1)`).toEqual([{outcome:"OK"}]);
      throw failure;
    })).rejects.toBe(failure);
    expect(await fixture.admin.registrationTrialChoice.count({where:{applicationId:fixture.aliceApplication}})).toBe(0);
    expect(await fixture.admin.trialAssessment.count({where:{applicationId:fixture.aliceApplication}})).toBe(0);
  });
  it("schedules only one concurrent Student into the final seat",async()=>{
    const results=await Promise.all([
      fixture.asAlice(true,tx=>tx.$queryRaw<Array<{outcome:string}>>`SELECT * FROM public.oak_registration_schedule_trial(${slot}::uuid,1)`),
      withRegistration(fixture.bobProof.token,true,tx=>tx.$queryRaw<Array<{outcome:string}>>`SELECT * FROM public.oak_registration_schedule_trial(${slot}::uuid,1)`,fixture.runtime),
    ]);
    expect(results.map(rows=>rows[0]?.outcome).sort()).toEqual(["OK","UNAVAILABLE"]);
    expect(await fixture.admin.trialAssessment.count()).toBe(1);
  });

  it("gives only one concurrent applicant the final place", async () => {
    const results = await Promise.all([
      fixture.asAlice(true, tx => reserve(tx)),
      withRegistration(fixture.bobProof.token, true, tx => reserve(tx), fixture.runtime),
    ]);
    expect(results.map(rows => rows[0]?.outcome).sort()).toEqual(["OK", "UNAVAILABLE"]);
    const count = await fixture.admin.registrationTrialChoice.count({ where: { slotId: slot } });
    expect(count).toBe(1);
  });

  it("preserves one immutable selection on retries and rejects changed versions", async () => {
    expect(await fixture.asAlice(true, tx => reserve(tx))).toEqual([{ outcome: "OK" }]);
    expect(await fixture.asAlice(true, tx => reserve(tx))).toEqual([{ outcome: "OK" }]);
    expect(await fixture.asAlice(true, tx => reserve(tx, 2))).toEqual([{ outcome: "CONFLICT" }]);
    expect(await fixture.admin.registrationTrialChoice.count({ where: { slotId: slot } })).toBe(1);
  });

  it("rejects stale, inactive and elapsed slots before allocating a place", async () => {
    expect(await fixture.asAlice(true, tx => reserve(tx, 2))).toEqual([{ outcome: "UNAVAILABLE" }]);
    await fixture.admin.trialSlot.update({ where: { id: slot }, data: { active: false } });
    expect(await fixture.asAlice(true, tx => reserve(tx))).toEqual([{ outcome: "UNAVAILABLE" }]);
    await fixture.admin.trialSlot.update({ where: { id: slot }, data: {
      active: true, startsAt: new Date(Date.now() - 7_200_000), endsAt: new Date(Date.now() - 3_600_000),
    } });
    expect(await fixture.asAlice(true, tx => reserve(tx))).toEqual([{ outcome: "UNAVAILABLE" }]);
  });

  it("reports full-slot availability without exposing applicant identities", async () => {
    await fixture.asAlice(true, tx => reserve(tx));
    const rows = await withRegistration(fixture.bobProof.token, true, tx =>
      tx.$queryRaw<Array<{ id: string; remaining: number }>>`
        SELECT id,remaining FROM public.oak_trial_slots_list() WHERE id=${slot}::uuid
      `, fixture.runtime);
    expect(rows).toEqual([{ id: slot, remaining: 0 }]);
  });
});
