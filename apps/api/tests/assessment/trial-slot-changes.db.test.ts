import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRegistrationDatabase } from "../registration/helpers.js";
import { withRegistration } from "../../src/modules/registration/capability.js";
import { sendTrialChangeEmails, type TrialChangeEmail } from "../../src/modules/assessment/trial-change-email.js";
import { getRegistrationDetail, scheduleTrial } from "../../src/modules/assessment/assessment.service.js";
import { sendPendingAssessmentNotification } from "../../src/modules/assessment/notifications.service.js";
import type { AssessmentNotificationMessage } from "../../src/lib/email.js";

const fixture = createRegistrationDatabase();
const slots: string[] = [];
const admin = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => fixture.asUser(fixture.actor.id, work);
const start = new Date(Date.now() + 7 * 86_400_000);
const end = new Date(start.getTime() + 90 * 60_000);
const nextStart = new Date(start.getTime() + 7*86_400_000);
const nextEnd = new Date(end.getTime() + 7*86_400_000);
type Preview = { token: string; version: number; applicants: unknown[] };
async function preview(id: string) {
  return admin(async tx => (await tx.$queryRaw<Array<{ value: Preview }>>`SELECT public.oak_trial_slot_change_preview(${id}::uuid) AS value`)[0]!.value);
}
async function change(id: string, token: string, operation = randomUUID(), capacity = 10, active = true, version = 1) {
  return admin(tx => tx.$queryRaw<Array<{ outcome: string; new_version: number; delivery_ids: string[] }>>`
    SELECT * FROM public.oak_trial_slot_change(${id}::uuid,${operation}::uuid,${version}::integer,
      ${nextStart}::timestamptz,${nextEnd}::timestamptz,${capacity}::integer,${active}::boolean,${token}::text,true)`);
}
async function seed(includeBob = true) {
  const id = randomUUID(); slots.push(id);
  await fixture.admin.trialSlot.create({ data: { id, startsAt: start, endsAt: end, capacity: 10 } });
  for (const [applicationId, userId] of [[fixture.aliceApplication, fixture.alice.id], [fixture.bobApplication, fixture.bob.id]] as const) {
    await fixture.admin.registrationApplication.update({ where: { id: applicationId }, data: {
      stage: "SUBMITTED", submittedAt: new Date(), submissionHash: "c".repeat(64), submitOperationId: randomUUID(),
      status: applicationId === fixture.bobApplication && includeBob ? "FREE_TRIAL_SCHEDULED" : "NEW",
    } });
    await fixture.admin.studentProfile.create({ data: { applicationId, firstName: userId === fixture.alice.id ? "Alice" : "Bob",
      surname: "Synthetic", gender: "female", dateOfBirth: new Date("2000-01-01"), ageAtSubmission: 26,
      mobile: "9171234567", houseAndLot: "Synthetic", barangay: "Synthetic", municipality: "Taguig", province: "Metro Manila", validIdType: "passport" } });
    if (applicationId === fixture.aliceApplication || includeBob) await fixture.admin.registrationTrialChoice.create({ data: {
      applicationId, slotId: id, selectedVersion: 1, selectedStart: start, selectedEnd: end,
    } });
  }
  if (includeBob) await fixture.admin.trialAssessment.create({ data: { applicationId: fixture.bobApplication,
    operationId: randomUUID(), startsAt: start, endsAt: end, capacity: 10, scheduledBy: fixture.actor.id } });
  return id;
}

describe("reviewed occupied trial slot changes", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterEach(async () => {
    for (const id of slots) {
      await fixture.admin.trialSlotChangeEmail.deleteMany({ where: { operation: { slotId: id } } });
      await fixture.admin.trialSlotOperation.deleteMany({ where: { slotId: id } });
      await fixture.admin.registrationTrialChoice.deleteMany({ where: { slotId: id } });
      await fixture.admin.trialSlot.deleteMany({ where: { id } });
    }
    slots.length = 0;
  });
  afterAll(() => fixture.close());
  it("locks submitted slots against arbitrary dates, duration and capacity edits",async()=>{
    const id=await seed();const review=await preview(id);
    expect(await admin(tx=>tx.$queryRaw`SELECT public.oak_trial_slot_is_locked(${id}::uuid) AS locked`)).toEqual([{locked:true}]);
    for(const [begins,ends,capacity] of [[new Date(start.getTime()+86400000),new Date(end.getTime()+86400000),10],[nextStart,new Date(nextEnd.getTime()+60000),10],[nextStart,nextEnd,9]] as const){
      expect(await admin(tx=>tx.$queryRaw`SELECT * FROM public.oak_trial_slot_change(${id}::uuid,${randomUUID()}::uuid,1,${begins},${ends},${capacity}::integer,true,${review.token},true)`)).toMatchObject([{outcome:"LOCKED"}]);
    }
    expect(await fixture.admin.trialSlotChangeEmail.count()).toBe(0);
    expect(await fixture.admin.trialSlot.findUniqueOrThrow({where:{id}})).toMatchObject({version:1,startsAt:start,endsAt:end});
  });
  it("retains ordinary edits before any submitted selection",async()=>{
    const id=randomUUID();slots.push(id);await fixture.admin.trialSlot.create({data:{id,startsAt:start,endsAt:end,capacity:10}});
    expect(await admin(tx=>tx.$queryRaw`SELECT public.oak_trial_slot_is_locked(${id}::uuid) AS locked`)).toEqual([{locked:false}]);
    const review=await preview(id);
    expect(await admin(tx=>tx.$queryRaw`SELECT * FROM public.oak_trial_slot_change(${id}::uuid,${randomUUID()}::uuid,1,
      ${new Date(start.getTime()+86400000)},${new Date(end.getTime()+86400000)},8,true,${review.token},true)`)).toMatchObject([{outcome:"OK"}]);
  });
  it("blocks a next-week move into another trial slot without moving Students or sending emails",async()=>{
    const id=await seed();const collision=randomUUID();slots.push(collision);
    await fixture.admin.trialSlot.create({data:{id:collision,startsAt:nextStart,endsAt:nextEnd,capacity:10}});
    await expect(change(id,(await preview(id)).token)).rejects.toMatchObject({meta:{code:"23P01"}});
    expect(await fixture.admin.trialSlot.findUniqueOrThrow({where:{id}})).toMatchObject({version:1,startsAt:start});
    expect(await fixture.admin.trialSlotChangeEmail.count()).toBe(0);
  });

  it("keeps original selections/history, updates appointments and confirms the new current times", async () => {
    const id = await seed(); const review = await preview(id);
    expect(review.applicants).toHaveLength(2);
    const [result] = await change(id, review.token);
    expect(result?.outcome).toBe("OK"); expect(result?.delivery_ids).toHaveLength(2);
    expect((await fixture.admin.registrationTrialChoice.findUniqueOrThrow({ where: { applicationId: fixture.aliceApplication } })).selectedStart).toEqual(start);
    expect((await fixture.admin.trialAssessment.findUniqueOrThrow({ where: { applicationId: fixture.bobApplication } })).startsAt).toEqual(nextStart);
    const detail = await admin(tx => getRegistrationDetail(tx, fixture.aliceApplication));
    expect(detail.selectedTrial?.startsAt).toBe(nextStart.toISOString());
    const receipt = await admin(tx => scheduleTrial(tx, fixture.aliceApplication, {
      operationId: randomUUID(), version: detail.version, startsAt: start.toISOString(), endsAt: end.toISOString(), capacity: 10, timezone: "Asia/Manila", confirmed: true,
    }, fixture.actor.id));
    expect(receipt.startsAt).toBe(nextStart.toISOString());
    expect((await fixture.admin.trialSlotOperation.findFirstOrThrow({ where: { slotId: id } })).changeSnapshot).toBeTruthy();
  });

  it("replays a confirmed operation without duplicate emails and rejects changed retries", async () => {
    const id = await seed(); const review = await preview(id); const operation = randomUUID();
    const [first] = await change(id, review.token, operation);
    const [again] = await change(id, review.token, operation);
    expect(again).toEqual({ ...first, outcome: "REPLAY" });
    expect((await change(id, review.token, operation, 9))[0]?.outcome).toBe("CONFLICT");
    expect(await fixture.admin.trialSlotChangeEmail.count()).toBe(2);
  });

  it("rejects stale applicant reviews and capacity below reservations without partial writes", async () => {
    const id = await seed(); const review = await preview(id);
    expect((await change(id, review.token, randomUUID(), 1))[0]?.outcome).toBe("CAPACITY");
    await fixture.admin.registrationApplication.update({ where: { id: fixture.bobApplication }, data: { version: 2 } });
    expect((await change(id, review.token))[0]?.outcome).toBe("CONFLICT");
    expect((await fixture.admin.trialSlot.findUniqueOrThrow({ where: { id } })).version).toBe(1);
    expect(await fixture.admin.trialSlotChangeEmail.count()).toBe(0);
  });

  it("refuses ordinary occupied availability edits and retains the original reservation", async () => {
    const id = await seed(); const review = await preview(id);
    expect((await change(id, review.token, randomUUID(), 10, false))[0]?.outcome).toBe("LOCKED");
    expect(await admin(tx => tx.$queryRaw`SELECT * FROM public.oak_assessment_interval_conflicts(${start}::timestamptz,${end}::timestamptz)`))
      .toEqual([{ assessment: true, training: false }]);
  });

  it("sends committed snapshot emails, retries failure and skips successful sends", async () => {
    const id = await seed(); const [result] = await change(id, (await preview(id)).token);
    let fail = true;
    const sender = vi.fn(async (_message: AssessmentNotificationMessage) => {
      expect((await fixture.admin.trialSlot.findUniqueOrThrow({ where: { id } })).version).toBe(2);
      if (fail) throw new Error("synthetic provider failure");
      return { providerId: randomUUID() };
    });
    await sendTrialChangeEmails(work => fixture.asUser(fixture.actor.id, tx => work(tx)), result!.delivery_ids, sender);
    expect(await fixture.admin.trialSlotChangeEmail.count({ where: { state: "FAILED" } })).toBe(2);
    fail = false;
    await sendTrialChangeEmails(work => fixture.asUser(fixture.actor.id, tx => work(tx)), result!.delivery_ids, sender);
    await sendTrialChangeEmails(work => fixture.asUser(fixture.actor.id, tx => work(tx)), result!.delivery_ids, sender);
    expect(sender).toHaveBeenCalledTimes(4);
    expect(sender.mock.calls[0]?.[0].text).toContain("Previous:");
    expect(sender.mock.calls.map(call => call[0].text).some(text => text.includes("awaiting Admin"))).toBe(true);
    expect(sender.mock.calls.map(call => call[0].text).some(text => text.includes("remains confirmed"))).toBe(true);
    expect(await fixture.admin.trialSlotChangeEmail.count({ where: { state: "SENT" } })).toBe(2);
  });

  it("supersedes unsent older changes and denies Student review or dispatch", async () => {
    const id = await seed(); await change(id, (await preview(id)).token);
    const review = await preview(id);
    await admin(tx => tx.$queryRaw`SELECT * FROM public.oak_trial_slot_change(${id}::uuid,${randomUUID()}::uuid,2,
      ${new Date(nextStart.getTime() + 7*86_400_000)}::timestamptz,${new Date(nextEnd.getTime() + 7*86_400_000)}::timestamptz,10,true,${review.token}::text,true)`);
    expect(await fixture.admin.trialSlotChangeEmail.count({ where: { state: "SUPERSEDED" } })).toBe(2);
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw`SELECT public.oak_trial_slot_change_preview(${id}::uuid)`)).rejects.toBeDefined();
    const email = await fixture.admin.trialSlotChangeEmail.findFirstOrThrow();
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw<TrialChangeEmail[]>`SELECT * FROM public.oak_trial_change_email_claim(${email.id}::uuid,${randomUUID()}::uuid)`)).rejects.toBeDefined();
  });

  it("permits only one competing reservation or reviewed change", async () => {
    const id = await seed(false); const review = await preview(id);
    await fixture.admin.user.update({ where: { id: fixture.bob.id }, data: { emailVerifiedAt: new Date() } });
    await fixture.admin.emailVerificationChallenge.update({ where: { applicationId: fixture.bobApplication }, data: { consumedAt: new Date() } });
    await fixture.admin.registrationCapability.update({ where: { tokenHash: fixture.bobProof.tokenHash }, data: { verifiedAt: new Date() } });
    const results = await Promise.all([
      change(id, review.token),
      withRegistration(fixture.bobProof.token, true, tx => tx.$queryRaw<Array<{ outcome: string }>>`SELECT * FROM public.oak_registration_reserve_trial(${id}::uuid,1)`, fixture.runtime),
    ]);
    expect(results.flat().filter(row => row.outcome === "OK")).toHaveLength(1);
  });

  it("blocks an old failed confirmation after rescheduling while preserving its frozen snapshot", async () => {
    const id = await seed();
    const receipt = await admin(tx => scheduleTrial(tx, fixture.bobApplication, {
      operationId: randomUUID(), version: 1, startsAt: start.toISOString(), endsAt: end.toISOString(), capacity: 10, timezone: "Asia/Manila", confirmed: true,
    }, fixture.actor.id));
    const frozen = (await fixture.admin.emailDelivery.findUniqueOrThrow({ where: { id: receipt.delivery.id } })).trialSnapshot;
    await change(id, (await preview(id)).token);
    const detail = await admin(tx => getRegistrationDetail(tx, fixture.bobApplication));
    expect(detail.deliveries?.find(delivery => delivery.id === receipt.delivery.id)?.outdated).toBe(true);
    const sender = vi.fn(async () => ({ providerId: randomUUID() }));
    await expect(sendPendingAssessmentNotification(work => fixture.asUser(fixture.actor.id, tx => work(tx)), receipt.delivery.id, fixture.actor.id, sender))
      .rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
    expect(sender).not.toHaveBeenCalled();
    expect((await fixture.admin.emailDelivery.findUniqueOrThrow({ where: { id: receipt.delivery.id } })).trialSnapshot).toEqual(frozen);
  });
});
