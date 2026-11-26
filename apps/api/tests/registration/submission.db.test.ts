import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRegistrationDatabase } from "./helpers.js";
import { appendRegistrationAudit, createRegistrationCapability, registrationCapabilityHash, withRegistration } from "../../src/modules/registration/capability.js";
import { hashAuditPayload, verifyAuditChain } from "../../src/modules/audit/audit.service.js";
import { createRegistrationService, type RegistrationOtpMessage } from "../../src/modules/registration/registration.service.js";
import { createOtpTools } from "../../src/modules/registration/otp.service.js";
import type { RegistrationStartRequest, RegistrationSubmitRequest } from "@oak/shared";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { verifyPassword } from "../../src/modules/auth/password.service.js";
import { createRegistrationDocumentService } from "../../src/modules/documents/registration-documents.service.js";
import { imageValidationFixtures } from "../../scripts/helpers/image-validation-fixtures.js";
import { createRegistrationSubmissionService } from "../../src/modules/registration/submission.service.js";
import type { AssessmentNotificationMessage } from "../../src/lib/email.js";
import { retryRegistrationReceiptEmail } from "../../src/modules/assessment/submission-email.js";
import {getRegistrationDetail,recordAssessmentDecision,scheduleTrial} from "../../src/modules/assessment/assessment.service.js";

const fixture = createRegistrationDatabase();

function service(fail = false) {
  const messages: RegistrationOtpMessage[] = [];
  return { messages, api: createRegistrationService({ client: fixture.runtime, otpKey: "d".repeat(64),
    sendOtp: async message => {
      messages.push(message);
      if (fail) throw new Error("synthetic provider failure");
      return { providerId: randomUUID() };
    },
  }) };
}

function credentials(): RegistrationStartRequest {
  return { operationId: randomUUID(), email: `${randomUUID()}@example.test`,
    studentType: "newly-white-belt", password: "Synthetic-Registration1!" };
}

async function startOwned(api: ReturnType<typeof createRegistrationService>, input: RegistrationStartRequest) {
  fixture.ownRegistrationOperation(input.operationId);
  try { return await api.start(input); }
  finally {
    const user = await fixture.admin.user.findUnique({ where: { email: input.email }, select: { id: true } });
    if (user) fixture.ownCreatedUser(user.id, input.email);
  }
}

async function openCooldown(applicationId: string): Promise<void> {
  await fixture.admin.$executeRaw`UPDATE public.email_verification_challenges SET
    "issuedAt"=CURRENT_TIMESTAMP-INTERVAL '61 seconds',
    "expiresAt"=CURRENT_TIMESTAMP+INTERVAL '539 seconds',
    "resendAfter"=CURRENT_TIMESTAMP-INTERVAL '1 second' WHERE "applicationId"=${applicationId}::uuid`;
}

describe("registration foundation on the restricted disposable database", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterAll(() => fixture.close());

  it("reopens only a matching expired draft and requires a new OTP", async () => {
    const { api, messages } = service();
    const input = credentials();
    const first = await startOwned(api, input);
    const user = await fixture.admin.user.findUniqueOrThrow({ where: { email: input.email } });
    const draft = await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { currentUserId: user.id } });
    await fixture.admin.$executeRaw`UPDATE public.registration_applications
      SET "createdAt"=statement_timestamp()-interval '2 hours' WHERE id=${draft.id}::uuid`;
    await fixture.admin.$executeRaw`UPDATE public.email_verification_challenges
      SET "issuedAt"=statement_timestamp()-interval '2 hours', "expiresAt"=statement_timestamp()-interval '110 minutes',
      "resendAfter"=statement_timestamp()-interval '119 minutes' WHERE "applicationId"=${draft.id}::uuid`;
    await fixture.admin.$executeRaw`UPDATE public.registration_capabilities
      SET "revokedAt"=statement_timestamp() WHERE "applicationId"=${draft.id}::uuid`;

    await expect(startOwned(api, { ...input, operationId: randomUUID(), password: "Incorrect-Password1!" }))
      .rejects.toMatchObject({ code: "EMAIL_ALREADY_REGISTERED" });
    expect(messages).toHaveLength(1);
    const recovered = await startOwned(api, { ...input, operationId: randomUUID() });
    expect(messages).toHaveLength(2);
    expect(recovered.challengeId).not.toBe(first.challengeId);
    expect(await api.current(recovered.registrationToken)).toEqual({ next: "verify-email", verified: false });
    await expect(api.current(first.registrationToken)).rejects.toMatchObject({ code: "REGISTRATION_EXPIRED" });
    const verification = await api.verifyEmail(recovered.registrationToken, {
      challengeId: recovered.challengeId, code: messages[1]!.code,
    });
    expect(verification.verified).toBe(true);
    expect((await fixture.admin.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash).toBe(user.passwordHash);
  });

  it("runs the mounted consent, binary upload, finalize and current flow through restricted services", async () => {
    await fixture.verifyAlice();
    const submission = createRegistrationSubmissionService(fixture.runtime);
    const storage = { upload: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined) };
    const documents = createRegistrationDocumentService({ client: fixture.runtime, storage });
    const runtime = createApp({ registration: service().api, registrationSubmission: submission, registrationDocuments: documents });
    const proof = fixture.aliceProof.token;
    try {
      const agreed = await request(runtime.app).post("/api/v1/registrations/agreements")
        .set("X-Client-Platform", "mobile").set("X-Registration-Token", proof).send({ operationId: randomUUID(),
          policyVersion: "registration-2026-11-06", waiver: true, fitness: true, terms: true });
      expect(agreed.status).toBe(200);
      const content = (await imageValidationFixtures())[0]!.input;
      const upload = (slot: string) => request(runtime.app).put(`/api/v1/registrations/documents/${slot}`)
        .set("X-Client-Platform", "mobile").set("X-Registration-Token", proof).set("Content-Type", "image/png")
        .set("X-File-Extension", "png").set("X-Registration-Operation-Id", randomUUID())
        .set("X-Registration-Consent-Id", agreed.body.consentId).send(content.bytes);
      const photo = await upload("photo2x2"); const id = await upload("validId");
      expect(photo.status).toBe(201); expect(id.status).toBe(201);
      const final = await request(runtime.app).post("/api/v1/registrations/submit")
        .set("X-Client-Platform", "mobile").set("X-Registration-Token", proof).send({ operationId: randomUUID(),
          consentId: agreed.body.consentId, photoDocumentId: photo.body.documentId, validIdDocumentId: id.body.documentId,
          profile: { firstName: "Synthetic", surname: "Applicant", gender: "female", dateOfBirth: "2000-01-01", mobile: "9175550100",
            houseAndLot: "Fixture", barangay: "Fixture", municipality: "Taguig", province: "Metro Manila", validIdType: "school-id" } });
      expect(final.status).toBe(201); expect(final.body.status).toBe("New");
      expect(final.headers["set-cookie"]).toBeUndefined(); expect(storage.upload).toHaveBeenCalledTimes(2);
      expect((await request(runtime.app).get("/api/v1/registrations/current")
        .set("X-Client-Platform", "mobile").set("X-Registration-Token", proof)).body)
        .toEqual({ next: "await-assessment", verified: true, receipt: final.body });
    } finally { runtime.close(); }
  });

  async function submissionSetup() {
    await fixture.verifyAlice();
    const submission = createRegistrationSubmissionService(fixture.runtime);
    const agreement = { operationId: randomUUID(), policyVersion: "registration-2026-11-06" as const,
      waiver: true as const, fitness: true as const, terms: true as const };
    const consent = await submission.agreements(fixture.aliceProof.token, agreement);
    const storage = { upload: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined) };
    const documents = createRegistrationDocumentService({ storage, client: fixture.runtime });
    const content = (await imageValidationFixtures())[0]!.input;
    const photo = await documents.upload(fixture.aliceProof.token, { operationId: randomUUID(), consentId: consent.consentId, slot: "photo2x2" }, content);
    const id = await documents.upload(fixture.aliceProof.token, { operationId: randomUUID(), consentId: consent.consentId, slot: "validId" }, content);
    const input: RegistrationSubmitRequest = { operationId: randomUUID(), consentId: consent.consentId,
      photoDocumentId: photo.documentId, validIdDocumentId: id.documentId, profile: {
        firstName: "Synthetic", surname: "Applicant", gender: "female", dateOfBirth: "2000-02-29", mobile: "9175550100",
        houseAndLot: "Synthetic fixture", barangay: "Fixture", municipality: "Taguig", province: "Metro Manila", validIdType: "school-id" } };
    return { submission, agreement, consent, input, storage };
  }

  it("starts a new verified-email attempt after rejection and preserves the rejected application", async () => {
    const { submission, input } = await submissionSetup();
    await submission.submit(fixture.aliceProof.token, input);
    await fixture.admin.registrationApplication.update({ where: { id: fixture.aliceApplication }, data: {
      status: "REJECTED", rejectedAt: new Date(),
    } });
    const before = await fixture.admin.user.findUniqueOrThrow({ where: { id: fixture.alice.id } });
    const { api, messages } = service();
    const next = { ...credentials(), email: before.email, password: "Fresh-Synthetic2!" };
    const started = await startOwned(api, next);
    expect(messages).toHaveLength(1);
    expect((await fixture.admin.user.findUniqueOrThrow({ where: { id: before.id } })).passwordHash).toBe(before.passwordHash);
    const old = await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { id: fixture.aliceApplication } });
    expect(old.status).toBe("REJECTED");
    expect(old.currentUserId).toBeNull();
    expect(old.registeredEmail).toBe(before.email);
    const current = await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { currentUserId: before.id } });
    expect(current.id).not.toBe(old.id);
    expect(current.stage).toBe("DRAFT");
    expect(current.pendingPasswordHash).not.toBeNull();
    expect(await fixture.runtime.$queryRaw`
      SELECT public.oak_login_trial_rejected(${before.id}::uuid) AS rejected
    `).toEqual([{ rejected: false }]);
    expect(await fixture.admin.studentProfile.count({ where: { applicationId: old.id } })).toBe(1);
    expect(await fixture.admin.registrationDocument.count({ where: { applicationId: old.id, state: "ATTACHED" } })).toBe(2);
    await expect(api.current(fixture.aliceProof.token)).rejects.toMatchObject({ code: "REGISTRATION_EXPIRED" });
    expect((await api.verifyEmail(started.registrationToken, {
      challengeId: started.challengeId, code: messages[0]!.code,
    })).verified).toBe(true);
    const after = await fixture.admin.user.findUniqueOrThrow({ where: { id: before.id } });
    expect(await verifyPassword(next.password, after.passwordHash)).toBe(true);
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { id: current.id } })).pendingPasswordHash).toBeNull();
  });

  it("denies a second registration for a submitted pending applicant without sending an OTP", async () => {
    const { submission, input } = await submissionSetup();
    await submission.submit(fixture.aliceProof.token, input);
    const { api, messages } = service();
    const next = { ...credentials(), email: fixture.alice.id + "@example.test" };
    await expect(startOwned(api, next)).rejects.toMatchObject({ code: "EMAIL_ALREADY_REGISTERED" });
    expect(messages).toHaveLength(0);
  });

  it("pins the new workflow and requires slot selection and both ID sides on submission", async () => {
    const { api, messages } = service();
    const input = credentials();
    const first = await startOwned(api, input);
    const owner = await fixture.admin.user.findUniqueOrThrow({ where: { email: input.email }, include: { registration: true } });
    expect(owner.registration?.workflowVersion).toBe(2);
    const legacy: RegistrationStartRequest = { operationId: input.operationId, email: input.email,
      password: input.password, studentType: input.studentType };
    const restarted = await startOwned(api, legacy);
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({
      where: { currentUserId: owner.id },
    })).workflowVersion).toBe(2);
    const verified = await api.verifyEmail(restarted.registrationToken, {
      challengeId: first.challengeId, code: messages[0]!.code,
    });
    const submission = createRegistrationSubmissionService(fixture.runtime);
    await expect(submission.submit(verified.registrationToken, {
      operationId: randomUUID(), consentId: randomUUID(), photoDocumentId: randomUUID(), validIdDocumentId: randomUUID(),
      profile: { firstName: "Synthetic", surname: "Applicant", gender: "female", dateOfBirth: "2000-01-01",
        mobile: "9175550100", houseAndLot: "Fixture", barangay: "Fixture", municipality: "Taguig",
        province: "Metro Manila", validIdType: "school-id" },
    })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("keeps only one current reapplication when different new passwords race", async () => {
    const { submission, input } = await submissionSetup();
    await submission.submit(fixture.aliceProof.token, input);
    await fixture.admin.registrationApplication.update({ where: { id: fixture.aliceApplication }, data: {
      status: "REJECTED", rejectedAt: new Date(),
    } });
    const { api, messages } = service();
    const first = { ...credentials(), email: fixture.alice.id + "@example.test", password: "New-Synthetic2!" };
    const second = { ...credentials(), email: fixture.alice.id + "@example.test", password: "Other-Synthetic3!" };
    const results = await Promise.allSettled([startOwned(api, first), startOwned(api, second)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(messages).toHaveLength(1);
    expect(await fixture.admin.registrationApplication.count({ where: { userId: fixture.alice.id } })).toBe(2);
    expect(await fixture.admin.registrationApplication.count({ where: { currentUserId: fixture.alice.id } })).toBe(1);
  });

  it("requires the back for document version 2 and atomically attaches all three documents", async () => {
    const { submission, input } = await submissionSetup();
    await expect(submission.submit(fixture.aliceProof.token, {
      ...input, documentVersion: 2,
    })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const documents = createRegistrationDocumentService({
      client: fixture.runtime, storage: { upload: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined) },
    });
    const back = await documents.upload(fixture.aliceProof.token, {
      operationId: randomUUID(), consentId: input.consentId, slot: "validIdBack",
    }, (await imageValidationFixtures())[0]!.input);
    const selected = { ...input, documentVersion: 2 as const, validIdBackDocumentId: back.documentId };
    const receipt = await submission.submit(fixture.aliceProof.token, selected);
    expect(await submission.submit(fixture.aliceProof.token, selected)).toEqual(receipt);
    expect(await fixture.admin.registrationDocument.count({
      where: { applicationId: fixture.aliceApplication, state: "ATTACHED" },
    })).toBe(3);
  });

  it("rolls back a submission that uses the front document as its back", async () => {
    const { submission, input } = await submissionSetup();
    await expect(submission.submit(fixture.aliceProof.token, {
      ...input, documentVersion: 2, validIdBackDocumentId: input.validIdDocumentId,
    })).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({
      where: { id: fixture.aliceApplication },
    })).stage).toBe("DRAFT");
    expect(await fixture.admin.studentProfile.count({ where: { applicationId: fixture.aliceApplication } })).toBe(0);
  });

  it.each([false, true])("commits a selected trial and retries its receipt email safely (first send fails: %s)", async (failFirst) => {
    const { input } = await submissionSetup();
    let attempts = 0;
    const send = vi.fn(async (_message: AssessmentNotificationMessage) => {
      attempts += 1;
      expect((await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { id: fixture.aliceApplication } })).stage).toBe("SUBMITTED");
      if (failFirst && attempts === 1) throw new Error("synthetic mail failure");
      return { providerId: randomUUID() };
    });
    const submission = createRegistrationSubmissionService(fixture.runtime, send);
    const slotId = randomUUID();
    const start = new Date(Date.now() + 7 * 86_400_000);
    const end = new Date(start.getTime() + 90 * 60_000);
    await fixture.admin.trialSlot.create({ data: { id: slotId, startsAt: start, endsAt: end, capacity: 1 } });
    try {
      const selected = { ...input, trialSlot: { id: slotId, version: 1 } };
      const receipt = await submission.submit(fixture.aliceProof.token, selected);
      expect(send).toHaveBeenCalledTimes(1);
      const originalMessage=send.mock.calls[0]![0];
      const stored=await fixture.admin.registrationSubmissionEmail.findUniqueOrThrow({where:{applicationId:fixture.aliceApplication}});
      expect(stored.messageSnapshot).toMatchObject({automaticallyScheduled:true});
      expect(receipt.status).toBe("Free Trial Scheduled");
      expect((await fixture.admin.registrationApplication.findUniqueOrThrow({where:{id:fixture.aliceApplication}})).status).toBe("FREE_TRIAL_SCHEDULED");
      expect(await fixture.admin.trialAssessment.count({where:{applicationId:fixture.aliceApplication}})).toBe(1);
      // A retry must retain its original provider payload after the profile is edited.
      if(failFirst) await fixture.admin.studentProfile.update({where:{applicationId:fixture.aliceApplication},data:{firstName:"Changed synthetic name"}});
      expect(await fixture.admin.$queryRaw`SELECT state FROM public.registration_submission_emails WHERE "applicationId"=${fixture.aliceApplication}::uuid`)
        .toEqual([{ state: failFirst ? "FAILED" : "SENT" }]);
      await expect(fixture.asUser(fixture.bob.id, tx => tx.$queryRaw`
        SELECT * FROM public.oak_admin_submission_email_claim(${fixture.aliceApplication}::uuid,${randomUUID()}::uuid)`)).rejects.toBeDefined();
      const retried = await retryRegistrationReceiptEmail(work => fixture.asUser(fixture.actor.id, tx => work(tx)), fixture.aliceApplication, send);
      expect(retried.state).toBe("SENT");
      expect(await submission.submit(fixture.aliceProof.token, selected)).toEqual(receipt);
      expect(send).toHaveBeenCalledTimes(failFirst ? 2 : 1);
      if(failFirst) expect(send.mock.calls[1]![0]).toEqual(originalMessage);
      expect(send.mock.calls[0]?.[0].text).toContain("your free trial assessment is scheduled");
      expect(send.mock.calls[0]?.[0].idempotencyKey).toBe(`registration-scheduled/${fixture.aliceApplication}`);
      expect((await service().api.current(fixture.aliceProof.token))).toMatchObject({next:"await-assessment",receipt});
      expect(await fixture.admin.$queryRaw`SELECT state FROM public.registration_submission_emails WHERE "applicationId"=${fixture.aliceApplication}::uuid`).toEqual([{ state: "SENT" }]);
      const choice = await fixture.admin.registrationTrialChoice.findUniqueOrThrow({
        where: { applicationId: fixture.aliceApplication },
      });
      expect(choice.slotId).toBe(slotId);
      expect(choice.selectedStart).toEqual(start);
      expect(await fixture.admin.registrationTrialChoice.count({ where: { slotId } })).toBe(1);
      await expect(submission.submit(fixture.aliceProof.token, {
        ...selected, trialSlot: { id: slotId, version: 2 },
      })).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
    } finally {
      await fixture.admin.registrationTrialChoice.deleteMany({ where: { slotId } });
      await fixture.admin.trialSlot.delete({ where: { id: slotId } });
    }
  });

  it.each(["NEW_WHITE_BELT","EXPERIENCED"] as const)("keeps automatic %s appointments consistent through slot changes and no-show",async studentType=>{
    const {input}=await submissionSetup();
    await fixture.admin.registrationApplication.update({where:{id:fixture.aliceApplication},data:{studentType}});
    const slotId=randomUUID(),operation=randomUUID(),starts=new Date(Date.now()+7*86_400_000),ends=new Date(starts.getTime()+90*60_000);
    await fixture.admin.trialSlot.create({data:{id:slotId,startsAt:starts,endsAt:ends,capacity:10}});
    const admin=<T>(work:(tx:import("@prisma/client").Prisma.TransactionClient)=>Promise<T>)=>fixture.asUser(fixture.actor.id,work);
    try{
      const selected={...input,trialSlot:{id:slotId,version:1}};
      const submission=createRegistrationSubmissionService(fixture.runtime);
      const receipt=await submission.submit(fixture.aliceProof.token,selected);
      expect(receipt.status).toBe("Free Trial Scheduled");
      const original=await fixture.admin.registrationSubmissionEmail.findUniqueOrThrow({where:{applicationId:fixture.aliceApplication}});
      const detail=await admin(tx=>getRegistrationDetail(tx,fixture.aliceApplication));
      expect(detail.selectedTrial?.automaticallyScheduled).toBe(true);
      await expect(admin(tx=>scheduleTrial(tx,fixture.aliceApplication,{operationId:randomUUID(),version:detail.version,
        startsAt:starts.toISOString(),endsAt:ends.toISOString(),timezone:"Asia/Manila",capacity:10,confirmed:true},fixture.actor.id)))
        .rejects.toMatchObject({code:"REGISTRATION_CONFLICT"});
      const [preview]=await admin(tx=>tx.$queryRaw<Array<{value:{token:string}}>>`SELECT public.oak_trial_slot_change_preview(${slotId}::uuid) AS value`);
      const changedStart=new Date(starts.getTime()+7*86_400_000),changedEnd=new Date(ends.getTime()+7*86_400_000);
      const [changed]=await admin(tx=>tx.$queryRaw<Array<{outcome:string;delivery_ids:string[]}>>`SELECT * FROM public.oak_trial_slot_change(
        ${slotId}::uuid,${operation}::uuid,1,${changedStart}::timestamptz,${changedEnd}::timestamptz,10,true,${preview!.value.token},true)`);
      expect(changed?.outcome).toBe("OK");expect(changed?.delivery_ids).toHaveLength(1);
      expect(await fixture.admin.trialSlotChangeEmail.findFirstOrThrow({where:{operationId:operation}})).toMatchObject({confirmed:true,newStart:changedStart,newEnd:changedEnd});
      expect(await fixture.admin.trialAssessment.findUniqueOrThrow({where:{applicationId:fixture.aliceApplication}})).toMatchObject({startsAt:changedStart,endsAt:changedEnd});
      expect((await fixture.admin.registrationSubmissionEmail.findUniqueOrThrow({where:{applicationId:fixture.aliceApplication}})).messageSnapshot).toEqual(original.messageSnapshot);
      expect(await submission.submit(fixture.aliceProof.token,selected)).toEqual(receipt);
      const application=await fixture.admin.registrationApplication.findUniqueOrThrow({where:{id:fixture.aliceApplication}});
      const decision={decision:"REJECT" as const,noShow:true as const,confirmed:true as const,operationId:randomUUID(),version:application.version};
      await expect(admin(tx=>recordAssessmentDecision(tx,fixture.aliceApplication,decision,fixture.actor.id))).rejects.toMatchObject({code:"REGISTRATION_CONFLICT"});
      // Privileged time-fixture setup simulates the appointment having elapsed; production clocks stay real.
      await fixture.admin.trialAssessment.update({where:{applicationId:fixture.aliceApplication},data:{startsAt:new Date(Date.now()-7_200_000),endsAt:new Date(Date.now()-3_600_000)}});
      expect((await admin(tx=>recordAssessmentDecision(tx,fixture.aliceApplication,decision,fixture.actor.id))).status).toBe("Rejected");
      expect((await fixture.admin.trialAssessment.findUniqueOrThrow({where:{applicationId:fixture.aliceApplication}})).noShow).toBe(true);
    }finally{
      await fixture.admin.trialSlotChangeEmail.deleteMany({where:{operationId:operation}});
      await fixture.admin.trialSlotOperation.deleteMany({where:{slotId}});
      await fixture.admin.registrationTrialChoice.deleteMany({where:{slotId}});
      await fixture.admin.trialSlot.delete({where:{id:slotId}});
    }
  });

  it("rolls back submission and profile when the chosen trial became unavailable", async () => {
    const { submission, input } = await submissionSetup();
    const slotId = randomUUID();
    const start = new Date(Date.now() + 7 * 86_400_000);
    await fixture.admin.trialSlot.create({ data: {
      id: slotId, startsAt: start, endsAt: new Date(start.getTime() + 90 * 60_000), capacity: 1, active: false,
    } });
    try {
      await expect(submission.submit(fixture.aliceProof.token, {
        ...input, trialSlot: { id: slotId, version: 1 },
      })).rejects.toMatchObject({ code: "TRIAL_SLOT_UNAVAILABLE" });
      expect((await fixture.admin.registrationApplication.findUniqueOrThrow({
        where: { id: fixture.aliceApplication },
      })).stage).toBe("DRAFT");
      expect(await fixture.admin.studentProfile.count({ where: { applicationId: fixture.aliceApplication } })).toBe(0);
      expect(await fixture.admin.registrationTrialChoice.count({ where: { slotId } })).toBe(0);
      expect(await fixture.admin.auditLog.count({ where: {
        action: "REGISTRATION_SUBMITTED", targetId: fixture.aliceApplication,
      } })).toBe(0);
    } finally {
      await fixture.admin.trialSlot.delete({ where: { id: slotId } });
    }
  });

  it("records agreements once without persisting a profile and orders new consent deterministically", async () => {
    await fixture.verifyAlice();
    const submission = createRegistrationSubmissionService(fixture.runtime);
    const input = { operationId: randomUUID(), policyVersion: "registration-2026-11-06" as const,
      waiver: true as const, fitness: true as const, terms: true as const };
    await expect(submission.agreements(fixture.bobProof.token, input)).rejects.toMatchObject({ code: "REGISTRATION_EXPIRED" });
    const first = await submission.agreements(fixture.aliceProof.token, input);
    expect(await submission.agreements(fixture.aliceProof.token, input)).toEqual(first);
    expect(await fixture.admin.studentProfile.count()).toBe(0);
    expect(await fixture.admin.consentEvidence.count()).toBe(1);
    expect(await fixture.admin.auditLog.count({ where: { action: "REGISTRATION_AGREEMENTS_ACCEPTED" } })).toBe(1);
    const newer = await submission.agreements(fixture.aliceProof.token, { ...input, operationId: randomUUID() });
    expect(new Date(newer.acceptedAt).getTime()).toBeGreaterThan(new Date(first.acceptedAt).getTime());
    expect(await submission.agreements(fixture.aliceProof.token, input)).toEqual(first);
  });

  it("finalizes adult profile/two attachments once, stays pending and returns stable progress without PII", async () => {
    const { submission, input } = await submissionSetup();
    const existingSessions = await fixture.admin.session.count({ where: { userId: fixture.alice.id } });
    const receipt = await submission.submit(fixture.aliceProof.token, input);
    expect(receipt).toEqual({ receiptId: fixture.aliceApplication, status: "New", submittedAt: expect.any(String) });
    expect(await submission.submit(fixture.aliceProof.token, input)).toEqual(receipt);
    const profile = await fixture.admin.studentProfile.findUniqueOrThrow({ where: { applicationId: fixture.aliceApplication } });
    expect(profile.ageAtSubmission).toBeGreaterThanOrEqual(18); expect(profile.guardianName).toBeNull();
    expect(profile.dateOfBirth.toISOString().slice(0, 10)).toBe(input.profile.dateOfBirth);
    expect(await fixture.admin.registrationDocument.count({ where: { applicationId: fixture.aliceApplication, state: "ATTACHED", cleanupPending: false } })).toBe(2);
    expect(await fixture.admin.auditLog.count({ where: { action: "REGISTRATION_SUBMITTED" } })).toBe(1);
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { id: fixture.aliceApplication } })).version).toBe(2);
    expect((await fixture.admin.user.findUniqueOrThrow({ where: { id: fixture.alice.id } })).status).toBe("PENDING_APPROVAL");
    expect(await fixture.admin.session.count({ where: { userId: fixture.alice.id } })).toBe(existingSessions);
    expect(await service().api.current(fixture.aliceProof.token)).toEqual({ next: "await-assessment", verified: true, receipt });
    await expect(submission.submit(fixture.aliceProof.token, { ...input, profile: { ...input.profile, surname: "Changed" } }))
      .rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
    await expect(submission.agreements(fixture.aliceProof.token, { operationId: randomUUID(), policyVersion: "registration-2026-11-06", waiver: true, fitness: true, terms: true }))
      .rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
  });

  it("uses Manila date for minor guardian requirements and rejects future birthdays", async () => {
    const { submission, input } = await submissionSetup();
    const dates = await fixture.admin.$queryRaw<Array<{ minor: string; future: string }>>`
      SELECT to_char((clock_timestamp() AT TIME ZONE 'Asia/Manila')::date-interval '17 years','YYYY-MM-DD') AS minor,
        to_char((clock_timestamp() AT TIME ZONE 'Asia/Manila')::date+1,'YYYY-MM-DD') AS future`;
    const minor = { ...input, profile: { ...input.profile, dateOfBirth: dates[0]!.minor } };
    await expect(submission.submit(fixture.aliceProof.token, minor)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(submission.submit(fixture.aliceProof.token, { ...input, profile: { ...input.profile, dateOfBirth: dates[0]!.future } }))
      .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const guardian = { name: "Synthetic Guardian", relationship: "parent" as const, occupation: "Synthetic occupation", contact: "9175550101" };
    await expect(submission.submit(fixture.aliceProof.token, { ...input, profile: { ...input.profile, guardian } }))
      .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await fixture.admin.studentProfile.count()).toBe(0);
    await submission.submit(fixture.aliceProof.token, { ...minor, profile: { ...minor.profile, guardian } });
    const profile = await fixture.admin.studentProfile.findUniqueOrThrow({ where: { applicationId: fixture.aliceApplication } });
    expect(profile.ageAtSubmission).toBe(17); expect(profile.guardianOccupation).toBe(guardian.occupation);
  });

  it("treats the eighteenth Manila birthday as adult and validates profile fields server-side", async () => {
    const { submission, input } = await submissionSetup();
    const dates = await fixture.admin.$queryRaw<Array<{ adult: string }>>`
      SELECT to_char((clock_timestamp() AT TIME ZONE 'Asia/Manila')::date-interval '18 years','YYYY-MM-DD') AS adult`;
    for (const invalid of [{ mobile: "09175550100" }, { dateOfBirth: "2001-02-29" }, { firstName: " " },
      { guardian: { name: "Synthetic", relationship: "parent", occupation: "", contact: "9175550101" } }]) {
      await expect(submission.submit(fixture.aliceProof.token, { ...input, profile: { ...input.profile, ...invalid } } as RegistrationSubmitRequest)).rejects.toThrow();
    }
    await submission.submit(fixture.aliceProof.token, { ...input, profile: { ...input.profile, dateOfBirth: dates[0]!.adult } });
    expect((await fixture.admin.studentProfile.findUniqueOrThrow({ where: { applicationId: fixture.aliceApplication } })).ageAtSubmission).toBe(18);
  });

  it("rejects missing/foreign/unclean/wrong-slot documents and stale consent without partial finalization", async () => {
    const { submission, input, agreement } = await submissionSetup();
    for (const change of [{ photoDocumentId: randomUUID() }, { photoDocumentId: input.validIdDocumentId },
      { validIdDocumentId: input.photoDocumentId }]) {
      await expect(submission.submit(fixture.aliceProof.token, { ...input, ...change })).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
    }
    const foreignConsent = await fixture.admin.consentEvidence.create({ data: { applicationId: fixture.bobApplication,
      operationId: randomUUID(), policyVersion: "registration-2026-11-06", waiver: true, fitness: true, terms: true } });
    const foreignId = randomUUID();
    await fixture.admin.registrationDocument.create({ data: { id: foreignId, applicationId: fixture.bobApplication,
      consentId: foreignConsent.id, operationId: randomUUID(), slot: "VALID_ID", state: "READY", objectKey: `${fixture.bobApplication}/${foreignId}.png`,
      mimeType: "image/png", byteSize: 5120, width: 400, height: 400, checksum: "a".repeat(64) } });
    await expect(submission.submit(fixture.aliceProof.token, { ...input, validIdDocumentId: foreignId }))
      .rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
    await fixture.admin.registrationDocument.update({ where: { id: input.photoDocumentId }, data: { state: "PENDING", cleanupPending: true } });
    await expect(submission.submit(fixture.aliceProof.token, input)).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
    await fixture.admin.registrationDocument.update({ where: { id: input.photoDocumentId }, data: { state: "READY", cleanupPending: false } });
    await submission.agreements(fixture.aliceProof.token, { ...agreement, operationId: randomUUID() });
    await expect(submission.submit(fixture.aliceProof.token, input)).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
    expect(await fixture.admin.studentProfile.count()).toBe(0);
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { id: fixture.aliceApplication } })).stage).toBe("DRAFT");
    expect(await fixture.admin.registrationDocument.count({ where: { state: "ATTACHED" } })).toBe(0);
  });

  it("serializes concurrent finalization into one profile/receipt/audit and rejects a competing operation", async () => {
    const { submission, input } = await submissionSetup();
    const receipts = await Promise.all([submission.submit(fixture.aliceProof.token, input), submission.submit(fixture.aliceProof.token, input)]);
    expect(receipts[0]).toEqual(receipts[1]);
    await expect(submission.submit(fixture.aliceProof.token, { ...input, operationId: randomUUID() })).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
    expect(await fixture.admin.studentProfile.count()).toBe(1);
    expect(await fixture.admin.auditLog.count({ where: { action: "REGISTRATION_SUBMITTED" } })).toBe(1);
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { id: fixture.aliceApplication } })).version).toBe(2);
  });

  it("rolls back profile/attachments/application when the final audit fails", async () => {
    const { input } = await submissionSetup();
    await expect(fixture.asAlice(true, tx => tx.$queryRaw`
      SELECT * FROM public.oak_registration_submit(${input.operationId}::uuid,${input.consentId}::uuid,
        ${input.photoDocumentId}::uuid,${input.validIdDocumentId}::uuid,${JSON.stringify(input.profile)}::jsonb,
        ${"a".repeat(64)},${"bad-audit-digest"})`)).rejects.toThrow();
    expect(await fixture.admin.studentProfile.count()).toBe(0);
    expect(await fixture.admin.registrationDocument.count({ where: { state: "READY" } })).toBe(2);
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { id: fixture.aliceApplication } })).stage).toBe("DRAFT");
    expect(await fixture.admin.auditLog.count({ where: { action: "REGISTRATION_SUBMITTED" } })).toBe(0);
  });

  async function documentSetup() {
    await fixture.verifyAlice();
    const consent = await fixture.admin.consentEvidence.create({ data: { applicationId: fixture.aliceApplication,
      operationId: randomUUID(), policyVersion: "registration-2026-11-06", waiver: true, fitness: true, terms: true } });
    const storage = { upload: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined) };
    const documents = createRegistrationDocumentService({ client: fixture.runtime, storage });
    return { consent, storage, documents, content: (await imageValidationFixtures())[0]!.input,
      request: { operationId: randomUUID(), consentId: consent.id, slot: "photo2x2" as const } };
  }

  it("stages only after current owned consent, commits Ready plus audit and replays without a second upload", async () => {
    const { documents, storage, content, request } = await documentSetup();
    const first = await documents.upload(fixture.aliceProof.token, request, content);
    expect(first).toEqual({ documentId: expect.any(String), slot: "photo2x2", state: "Ready" });
    expect(await documents.upload(fixture.aliceProof.token, request, content)).toEqual(first);
    expect(storage.upload).toHaveBeenCalledTimes(1);
    const row = await fixture.admin.registrationDocument.findUniqueOrThrow({ where: { id: first.documentId } });
    expect(row.state).toBe("READY"); expect(row.cleanupPending).toBe(false);
    expect(row.objectKey).toBe(`${fixture.aliceApplication}/${first.documentId}.png`);
    expect(await fixture.admin.auditLog.count({ where: { action: "REGISTRATION_DOCUMENT_READY" } })).toBe(1);
    await documents.cleanupPending(fixture.aliceProof.token, first.documentId);
    expect(storage.remove).not.toHaveBeenCalled();
    await expect(documents.upload(fixture.aliceProof.token, { ...request, slot: "validId" }, content))
      .rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
  });

  it("denies missing/foreign consent, unverified proof and submitted drafts before any Storage call", async () => {
    const { documents, storage, content, request } = await documentSetup();
    await expect(documents.upload(fixture.bobProof.token, request, content)).rejects.toMatchObject({ code: "REGISTRATION_EXPIRED" });
    await expect(documents.upload(fixture.aliceProof.token, { ...request, consentId: randomUUID() }, content))
      .rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
    await fixture.admin.registrationApplication.update({ where: { id: fixture.aliceApplication }, data: {
      stage: "SUBMITTED", submittedAt: new Date(), submitOperationId: randomUUID(), submissionHash: "a".repeat(64) } });
    await expect(documents.upload(fixture.aliceProof.token, request, content)).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
    expect(storage.upload).not.toHaveBeenCalled(); expect(storage.remove).not.toHaveBeenCalled();
  });

  it("retains owned cleanup metadata on provider/delete failure and never deletes another applicant's attempt", async () => {
    const { documents, storage, content, request } = await documentSetup();
    storage.upload.mockRejectedValue(new Error("synthetic provider failure"));
    storage.remove.mockRejectedValue(new Error("synthetic delete failure"));
    await expect(documents.upload(fixture.aliceProof.token, request, content)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    const row = await fixture.admin.registrationDocument.findUniqueOrThrow({ where: { operationId: request.operationId } });
    expect(row.state).toBe("PENDING"); expect(row.cleanupPending).toBe(true);
    expect(storage.remove).toHaveBeenCalledWith(row.objectKey);
    expect(await fixture.asAlice(true, tx => tx.$queryRaw`SELECT public.oak_registration_document_ready(${row.id}::uuid,${"a".repeat(64)}) AS ready`))
      .toEqual([{ ready: false }]);
    storage.remove.mockClear(); storage.remove.mockResolvedValue(undefined);
    await documents.cleanupPending(fixture.aliceProof.token, randomUUID());
    expect(storage.remove).not.toHaveBeenCalled();
    const foreignConsent = await fixture.admin.consentEvidence.create({ data: { applicationId: fixture.bobApplication,
      operationId: randomUUID(), policyVersion: "registration-2026-11-06", waiver: true, fitness: true, terms: true } });
    const foreignId = randomUUID();
    await fixture.admin.registrationDocument.create({ data: { id: foreignId, applicationId: fixture.bobApplication,
      consentId: foreignConsent.id, operationId: randomUUID(), slot: "VALID_ID", objectKey: `${fixture.bobApplication}/${foreignId}.png`,
      mimeType: "image/png", byteSize: 5120, width: 400, height: 400, checksum: "a".repeat(64) } });
    await documents.cleanupPending(fixture.aliceProof.token, foreignId);
    expect(storage.remove).not.toHaveBeenCalled();
    expect((await fixture.admin.registrationDocument.findUniqueOrThrow({ where: { id: foreignId } })).cleanupPending).toBe(false);
    await documents.cleanupPending(fixture.aliceProof.token, row.id);
    expect(storage.remove).toHaveBeenCalledWith(row.objectKey);
    expect(await fixture.admin.registrationDocument.count({ where: { id: row.id, cleanupPending: true } })).toBe(1);
    expect(await fixture.admin.auditLog.count({ where: { action: "REGISTRATION_DOCUMENT_READY" } })).toBe(0);
  });

  it("permits one writer for a concurrent operation and rechecks consent after external upload", async () => {
    const { documents, storage, content, request } = await documentSetup();
    let entered!: () => void; let release!: () => void;
    const uploading = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    storage.upload.mockImplementation(async () => { entered(); await held; });
    const first = documents.upload(fixture.aliceProof.token, request, content);
    const settled = first.then(() => ({ error: undefined }), (error: unknown) => ({ error }));
    try {
      await Promise.race([uploading, settled.then(result => {
        throw result.error ?? new Error("Upload completed before entering the Storage adapter.");
      })]);
      await expect(documents.upload(fixture.aliceProof.token, request, content)).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
      await fixture.admin.consentEvidence.create({ data: { applicationId: fixture.aliceApplication, operationId: randomUUID(),
        policyVersion: "registration-2026-11-06", waiver: true, fitness: true, terms: true, acceptedAt: new Date(Date.now() + 1000) } });
    } finally { release(); await settled; }
    expect((await settled).error).toMatchObject({ code: "REGISTRATION_CONFLICT" });
    expect(storage.upload).toHaveBeenCalledTimes(1); expect(storage.remove).toHaveBeenCalledTimes(1);
  });

  it("rolls back Ready when its atomic audit append fails", async () => {
    const { request } = await documentSetup();
    const documentId = randomUUID();
    const prepared = await fixture.asAlice(true, tx => tx.$queryRaw<Array<{ outcome: string }>>`
      SELECT * FROM public.oak_registration_document_prepare(${documentId}::uuid,${request.operationId}::uuid,
        ${request.consentId}::uuid,${"PHOTO_2X2"},${"image/png"},${5120}::integer,${400}::integer,${400}::integer,${"a".repeat(64)})`);
    expect(prepared[0]?.outcome).toBe("OK");
    await expect(fixture.asAlice(true, tx => tx.$queryRaw`
      SELECT public.oak_registration_document_ready(${documentId}::uuid,${"invalid-audit-digest"})`)).rejects.toThrow();
    expect((await fixture.admin.registrationDocument.findUniqueOrThrow({ where: { id: documentId } })).state).toBe("PENDING");
    expect(await fixture.admin.auditLog.count()).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // T018: Table-driven document, submission, RLS, rollback, and idempotency tests
  // ---------------------------------------------------------------------------

  it("rejects the table of spoofed, truncated, and out-of-bounds images through the document service before any storage write or DB persistence", async () => {
    // T018 Group 1: Verifies that magic byte and Sharp decode screening in the document
    // service protects both Supabase Storage and PostgreSQL from invalid or malicious files.
    // Untrusted uploads must be rejected in-process before executing oak_registration_document_prepare.
    const { documents, storage, request } = await documentSetup();
    const fixtures = await imageValidationFixtures();
    const rejectedCases = fixtures.filter(f => !f.accepted);
    expect(rejectedCases.length).toBeGreaterThanOrEqual(10);

    for (const testCase of rejectedCases) {
      await expect(
        documents.upload(fixture.aliceProof.token, { ...request, operationId: randomUUID() }, testCase.input),
        `Expected fixture "${testCase.name}" to be rejected by upload pipeline`,
      ).rejects.toMatchObject({ code: "UPLOAD_INVALID" });
    }

    // Defense-in-depth: Storage adapter must never be called for rejected files.
    expect(storage.upload).not.toHaveBeenCalled();
    // No database rows must be created in registration_documents for rejected attempts.
    expect(await fixture.admin.registrationDocument.count({ where: { applicationId: fixture.aliceApplication } })).toBe(0);
    // No audit log entries must be created for failed pre-checks.
    expect(await fixture.admin.auditLog.count({ where: { targetId: fixture.aliceApplication } })).toBe(0);
  });

  it("enforces table-driven profile validation in SQL and rejects invalid fields without profile persistence", async () => {
    // T018 Group 2: Table-driven verification of oak_registration_submit validation in PostgreSQL.
    // SQL owns Manila date calculation, boundary checking, and guardian requirements. Any schema
    // or SQL rejection must abort the transaction without creating student_profiles or altering stage.
    const { submission, input } = await submissionSetup();
    const invalidProfiles: Array<{ label: string; patch: Record<string, unknown> }> = [
      { label: "empty first name", patch: { firstName: "" } },
      { label: "whitespace-only surname", patch: { surname: "   " } },
      { label: "oversized first name (>100)", patch: { firstName: "A".repeat(101) } },
      { label: "oversized surname (>100)", patch: { surname: "B".repeat(101) } },
      { label: "oversized middle name (>100)", patch: { middleName: "C".repeat(101) } },
      { label: "oversized house and lot (>255)", patch: { houseAndLot: "H".repeat(256) } },
      { label: "invalid gender", patch: { gender: "other" } },
      { label: "mobile starting with 0", patch: { mobile: "09175550100" } },
      { label: "mobile with 9 digits", patch: { mobile: "917555010" } },
      { label: "mobile with 11 digits", patch: { mobile: "91755501000" } },
      { label: "mobile starting with 8", patch: { mobile: "8175550100" } },
      { label: "invalid validIdType", patch: { validIdType: "voter-id" } },
      { label: "invalid date format", patch: { dateOfBirth: "01-01-2000" } },
      { label: "leap day on non-leap year", patch: { dateOfBirth: "2001-02-29" } },
      // SQL explicitly rejects adult submissions when a guardian object is present:
      // ELSIF guardian IS NOT NULL THEN RETURN 'INVALID'
      { label: "adult with guardian provided", patch: { dateOfBirth: "2000-01-01", guardian: { name: "Guardian", relationship: "parent", occupation: "Doctor", contact: "9175550101" } } },
    ];

    for (const { label, patch } of invalidProfiles) {
      const badInput = { ...input, operationId: randomUUID(), profile: { ...input.profile, ...patch } };
      await expect(
        submission.submit(fixture.aliceProof.token, badInput as RegistrationSubmitRequest),
        `Expected profile variation "${label}" to be rejected`,
      ).rejects.toThrow();
    }

    // Zero profiles persisted and application remains DRAFT
    expect(await fixture.admin.studentProfile.count()).toBe(0);
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { id: fixture.aliceApplication } })).stage).toBe("DRAFT");
  });

  it("enforces table-driven document slot, state, and cross-application constraints on finalization", async () => {
    // T018 Group 3: Finalization requires exactly two owned, clean, READY documents
    // corresponding to slots PHOTO_2X2 and VALID_ID under the current consent.
    // Tests duplicate slots, swapped slots, foreign documents, and wrong states.
    const { submission, input } = await submissionSetup();

    // Prepare Bob's ready document for cross-application isolation check
    await fixture.admin.consentEvidence.create({ data: { applicationId: fixture.bobApplication,
      operationId: randomUUID(), policyVersion: "registration-2026-11-06", waiver: true, fitness: true, terms: true } });
    const bobConsent = await fixture.admin.consentEvidence.findFirstOrThrow({ where: { applicationId: fixture.bobApplication } });
    const bobPhotoId = randomUUID();
    await fixture.admin.registrationDocument.create({ data: { id: bobPhotoId, applicationId: fixture.bobApplication,
      consentId: bobConsent.id, operationId: randomUUID(), slot: "PHOTO_2X2", state: "READY", objectKey: `${fixture.bobApplication}/${bobPhotoId}.png`,
      mimeType: "image/png", byteSize: 5120, width: 400, height: 400, checksum: "b".repeat(64) } });

    // Prepare an extra photo document for Alice to test "two photos, no valid ID"
    const extraPhotoId = randomUUID();
    await fixture.admin.registrationDocument.create({ data: { id: extraPhotoId, applicationId: fixture.aliceApplication,
      consentId: input.consentId, operationId: randomUUID(), slot: "PHOTO_2X2", state: "READY", objectKey: `${fixture.aliceApplication}/${extraPhotoId}.png`,
      mimeType: "image/png", byteSize: 5120, width: 400, height: 400, checksum: "c".repeat(64) } });

    const invalidCombinations: Array<{ label: string; photoId: string; validId: string }> = [
      { label: "identical document ID for both slots", photoId: input.photoDocumentId, validId: input.photoDocumentId },
      { label: "swapped slots (photo in ID, ID in photo)", photoId: input.validIdDocumentId, validId: input.photoDocumentId },
      { label: "two photo documents (no valid ID)", photoId: input.photoDocumentId, validId: extraPhotoId },
      { label: "foreign document from Bob", photoId: bobPhotoId, validId: input.validIdDocumentId },
    ];

    for (const { label, photoId, validId } of invalidCombinations) {
      await expect(
        submission.submit(fixture.aliceProof.token, { ...input, operationId: randomUUID(), photoDocumentId: photoId, validIdDocumentId: validId }),
        `Expected combination "${label}" to be rejected`,
      ).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
    }

    // Verify documents remain READY and were not mistakenly ATTACHED
    expect(await fixture.admin.registrationDocument.count({ where: { state: "ATTACHED" } })).toBe(0);
    expect(await fixture.admin.studentProfile.count()).toBe(0);
  });

  it("enforces table-driven agreement validity and prevents document upload or finalization against superseded consent", async () => {
    // T018 Group 4: Agreement recording precedes document staging.
    // Any falsified agreement or outdated policyVersion must be rejected.
    // When an applicant re-accepts agreements, older consent evidence is superseded and
    // uploads or finalization referencing superseded consent IDs must be rejected.
    await fixture.verifyAlice();
    const submission = createRegistrationSubmissionService(fixture.runtime);

    // 1. Table of invalid agreement permutations
    const badAgreements = [
      { label: "waiver false", patch: { waiver: false } },
      { label: "fitness false", patch: { fitness: false } },
      { label: "terms false", patch: { terms: false } },
      { label: "outdated policyVersion", patch: { policyVersion: "registration-2025-01-01" } },
    ];
    for (const { label, patch } of badAgreements) {
      const req = { operationId: randomUUID(), policyVersion: "registration-2026-11-06" as const,
        waiver: true as const, fitness: true as const, terms: true as const, ...patch };
      await expect(submission.agreements(fixture.aliceProof.token, req as any), `Expected agreement "${label}" to be rejected`).rejects.toThrow();
    }

    // 2. Superseded consent flow:
    // Alice records initial consent C1
    const c1 = await submission.agreements(fixture.aliceProof.token, {
      operationId: randomUUID(), policyVersion: "registration-2026-11-06", waiver: true, fitness: true, terms: true,
    });
    const storage = { upload: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined) };
    const documents = createRegistrationDocumentService({ client: fixture.runtime, storage });
    const content = (await imageValidationFixtures())[0]!.input;

    // Alice uploads photo under C1
    const photo = await documents.upload(fixture.aliceProof.token, { operationId: randomUUID(), consentId: c1.consentId, slot: "photo2x2" }, content);
    expect(photo.state).toBe("Ready");

    // Alice re-accepts agreements, generating newer consent C2
    const c2 = await submission.agreements(fixture.aliceProof.token, {
      operationId: randomUUID(), policyVersion: "registration-2026-11-06", waiver: true, fitness: true, terms: true,
    });
    expect(c2.consentId).not.toBe(c1.consentId);

    // Alice attempts to upload validId using old consent C1 -> must be rejected with REGISTRATION_CONFLICT
    await expect(
      documents.upload(fixture.aliceProof.token, { operationId: randomUUID(), consentId: c1.consentId, slot: "validId" }, content),
    ).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });

    // Alice uploads validId under current consent C2
    const id = await documents.upload(fixture.aliceProof.token, { operationId: randomUUID(), consentId: c2.consentId, slot: "validId" }, content);
    expect(id.state).toBe("Ready");

    // Alice attempts to finalize using C2 but with photo from C1 (document consent mismatch) -> rejects
    const submitReq: RegistrationSubmitRequest = {
      operationId: randomUUID(), consentId: c2.consentId, photoDocumentId: photo.documentId, validIdDocumentId: id.documentId,
      profile: { firstName: "Synthetic", surname: "Applicant", gender: "female", dateOfBirth: "2000-01-01", mobile: "9175550100",
        houseAndLot: "Fixture", barangay: "Fixture", municipality: "Taguig", province: "Metro Manila", validIdType: "school-id" },
    };
    await expect(submission.submit(fixture.aliceProof.token, submitReq)).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
  });

  it("enforces table-driven document preparation idempotency and detects conflicting parameters in SQL", async () => {
    // T018 Group 5: Direct SQL contract testing of oak_registration_document_prepare.
    // Tests idempotent replay for READY documents vs conflicting parameters with same operationId.
    const { request } = await documentSetup();
    const docId = randomUUID();
    const opId = randomUUID();
    const checksum = "e".repeat(64);

    // 1. Initial prepare returns OK
    const prep1 = await fixture.asAlice(true, tx => tx.$queryRaw<Array<{ outcome: string; documentId: string; objectKey: string }>>`
      SELECT * FROM public.oak_registration_document_prepare(${docId}::uuid, ${opId}::uuid, ${request.consentId}::uuid,
        ${"PHOTO_2X2"}, ${"image/png"}, ${5120}::integer, ${400}::integer, ${400}::integer, ${checksum})`);
    expect(prep1[0]?.outcome).toBe("OK");
    expect(prep1[0]?.documentId).toBe(docId);

    // 2. Replay with same opId while still PENDING returns CONFLICT (concurrency guard)
    const prepPending = await fixture.asAlice(true, tx => tx.$queryRaw<Array<{ outcome: string }>>`
      SELECT * FROM public.oak_registration_document_prepare(${randomUUID()}::uuid, ${opId}::uuid, ${request.consentId}::uuid,
        ${"PHOTO_2X2"}, ${"image/png"}, ${5120}::integer, ${400}::integer, ${400}::integer, ${checksum})`);
    expect(prepPending[0]?.outcome).toBe("CONFLICT");

    // Transition to READY via oak_registration_document_ready
    const audit = hashAuditPayload({ documentId: docId, slot: "photo2x2", byteSize: 5120 });
    await fixture.asAlice(true, tx => tx.$queryRaw`SELECT public.oak_registration_document_ready(${docId}::uuid, ${audit})`);

    // 3. Exact replay once READY returns outcome 'READY' with original documentId
    const prepReplay = await fixture.asAlice(true, tx => tx.$queryRaw<Array<{ outcome: string; documentId: string }>>`
      SELECT * FROM public.oak_registration_document_prepare(${randomUUID()}::uuid, ${opId}::uuid, ${request.consentId}::uuid,
        ${"PHOTO_2X2"}, ${"image/png"}, ${5120}::integer, ${400}::integer, ${400}::integer, ${checksum})`);
    expect(prepReplay[0]?.outcome).toBe("READY");
    expect(prepReplay[0]?.documentId).toBe(docId);

    // 4. Conflicting parameter variations with the same opId return CONFLICT
    const conflicts = [
      { label: "changed checksum", checksum: "f".repeat(64), slot: "PHOTO_2X2", mime: "image/png", size: 5120, w: 400, h: 400 },
      { label: "changed slot", checksum, slot: "VALID_ID", mime: "image/png", size: 5120, w: 400, h: 400 },
      { label: "changed mime", checksum, slot: "PHOTO_2X2", mime: "image/jpeg", size: 5120, w: 400, h: 400 },
      { label: "changed size", checksum, slot: "PHOTO_2X2", mime: "image/png", size: 10240, w: 400, h: 400 },
      { label: "changed width", checksum, slot: "PHOTO_2X2", mime: "image/png", size: 5120, w: 800, h: 400 },
    ];
    for (const c of conflicts) {
      const res = await fixture.asAlice(true, tx => tx.$queryRaw<Array<{ outcome: string }>>`
        SELECT * FROM public.oak_registration_document_prepare(${randomUUID()}::uuid, ${opId}::uuid, ${request.consentId}::uuid,
          ${c.slot}, ${c.mime}, ${c.size}::integer, ${c.w}::integer, ${c.h}::integer, ${c.checksum})`);
      expect(res[0]?.outcome, `Expected ${c.label} to conflict`).toBe("CONFLICT");
    }
  });

  it("enforces table-driven cleanup restrictions preventing deletion of ready, attached, foreign, or invalid documents", async () => {
    // T018 Group 6: Tests oak_registration_document_cleanup constraints and RLS isolation.
    // Cleanup must ONLY operate on owned, PENDING attempts. READY and ATTACHED documents,
    // documents belonging to other applicants, or unknown UUIDs must return NULL.
    const { documents, storage, request } = await documentSetup();

    // 1. Prepare and ready a document
    const readyDoc = await documents.upload(fixture.aliceProof.token, request, (await imageValidationFixtures())[0]!.input);
    expect(readyDoc.state).toBe("Ready");

    // Attempting cleanup on READY doc returns null and storage.remove is never called
    await documents.cleanupPending(fixture.aliceProof.token, readyDoc.documentId);
    expect(storage.remove).not.toHaveBeenCalled();

    // 2. Create a PENDING document directly in DB
    const pendingDocId = randomUUID();
    await fixture.asAlice(true, tx => tx.$queryRaw`
      SELECT * FROM public.oak_registration_document_prepare(${pendingDocId}::uuid, ${randomUUID()}::uuid, ${request.consentId}::uuid,
        ${"VALID_ID"}, ${"image/png"}, ${5120}::integer, ${400}::integer, ${400}::integer, ${"d".repeat(64)})`);

    // Cleanup on PENDING document marks cleanupPending=true and returns objectKey
    const cleanedKey = await fixture.asAlice(true, async tx => {
      const rows = await tx.$queryRaw<Array<{ key: string | null }>>`
        SELECT public.oak_registration_document_cleanup(${pendingDocId}::uuid) AS key`;
      return rows[0]?.key;
    });
    expect(cleanedKey).toBe(`${fixture.aliceApplication}/${pendingDocId}.png`);
    const docRow = await fixture.admin.registrationDocument.findUniqueOrThrow({ where: { id: pendingDocId } });
    expect(docRow.cleanupPending).toBe(true);

    // 3. Foreign cleanup isolation: verified Bob cannot clean up Alice's pending document
    await fixture.admin.$transaction(async tx => {
      await tx.user.update({ where: { id: fixture.bob.id }, data: { emailVerifiedAt: new Date() } });
      await tx.emailVerificationChallenge.update({ where: { applicationId: fixture.bobApplication }, data: { consumedAt: new Date() } });
      await tx.registrationCapability.update({ where: { tokenHash: fixture.bobProof.tokenHash }, data: { verifiedAt: new Date() } });
    });
    const bobCleanedKey = await withRegistration(fixture.bobProof.token, true, async tx => {
      const rows = await tx.$queryRaw<Array<{ key: string | null }>>`
        SELECT public.oak_registration_document_cleanup(${pendingDocId}::uuid) AS key`;
      return rows[0]?.key;
    }, fixture.runtime);
    expect(bobCleanedKey).toBeNull();

    // 4. Cleanup on non-existent document returns null
    const nonExistentKey = await fixture.asAlice(true, async tx => {
      const rows = await tx.$queryRaw<Array<{ key: string | null }>>`
        SELECT public.oak_registration_document_cleanup(${randomUUID()}::uuid) AS key`;
      return rows[0]?.key;
    });
    expect(nonExistentKey).toBeNull();
  });

  it("freezes application upon submission, maintains complete tamper-evident audit chain, and idempotently replays receipt", async () => {
    // T018 Group 7: Verifies end-to-end immutability after submission, audit chain
    // continuity from agreements to submission, and deterministic replay of the final receipt.
    const { submission, input, agreement } = await submissionSetup();
    const initialReceipt = await submission.submit(fixture.aliceProof.token, input);
    expect(initialReceipt.status).toBe("New");

    // 1. Application is now SUBMITTED: any new agreement recording is rejected
    await expect(
      submission.agreements(fixture.aliceProof.token, { ...agreement, operationId: randomUUID() }),
    ).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });

    // 2. Application is SUBMITTED: document uploads are rejected
    const documents = createRegistrationDocumentService({ client: fixture.runtime, storage: { upload: vi.fn(), remove: vi.fn() } });
    await expect(
      documents.upload(fixture.aliceProof.token, { operationId: randomUUID(), consentId: input.consentId, slot: "photo2x2" }, (await imageValidationFixtures())[0]!.input),
    ).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });

    // 3. Idempotent replay with same operationId and same payload returns exact same receipt
    const replayReceipt = await submission.submit(fixture.aliceProof.token, input);
    expect(replayReceipt).toEqual(initialReceipt);

    // 4. Conflicting replay with same operationId but altered payload is rejected
    await expect(
      submission.submit(fixture.aliceProof.token, { ...input, profile: { ...input.profile, surname: "Tampered" } }),
    ).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });

    // 5. Competing submission with different operationId is rejected
    await expect(
      submission.submit(fixture.aliceProof.token, { ...input, operationId: randomUUID() }),
    ).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });

    // 6. Complete audit chain inspection: verify exact sequential events and hash links
    const auditLogs = await fixture.admin.auditLog.findMany({
      where: { targetId: fixture.aliceApplication },
      orderBy: { timestamp: "asc" },
    });
    const actions = auditLogs.map(l => l.action);
    expect(actions).toEqual([
      "REGISTRATION_AGREEMENTS_ACCEPTED",
      "REGISTRATION_DOCUMENT_READY",
      "REGISTRATION_DOCUMENT_READY",
      "REGISTRATION_SUBMITTED",
    ]);
    expect(auditLogs.every(l => l.userId === fixture.alice.id)).toBe(true);

    expect(verifyAuditChain(auditLogs)).toMatchObject({ valid: true, checkedRecords: 4 });
  });

  it("runs HTTP verification against the restricted database without granting a login session", async () => {
    const { api, messages } = service();
    const input = credentials();
    fixture.ownRegistrationOperation(input.operationId);
    const runtime = createApp({ registration: api });
    try {
      const started = await request(runtime.app).post("/api/v1/registrations/start")
        .set("X-Client-Platform", "mobile").send(input);
      expect(started.status).toBe(202);
      expect(started.headers["set-cookie"]).toBeUndefined();
      expect(messages).toHaveLength(1);
      const proof = started.body.registrationToken as string;
      const challengeId = started.body.challengeId as string;
      const verify = (code: string) => request(runtime.app).post("/api/v1/registrations/verify-email")
        .set("X-Client-Platform", "mobile").set("X-Registration-Token", proof).send({ challengeId, code });
      const wrong = messages[0]!.code === "000000" ? "000001" : "000000";
      expect((await verify(wrong)).status).toBe(400);
      const verified = await verify(messages[0]!.code);
      expect(verified.status).toBe(200);
      expect(verified.headers["set-cookie"]).toBeUndefined();
      expect(verified.body).not.toHaveProperty("sessionToken");
      expect((await request(runtime.app).get("/api/v1/registrations/current")
        .set("X-Client-Platform", "mobile").set("X-Registration-Token", verified.body.registrationToken)).body)
        .toEqual({ next: "complete-profile", verified: true });
      expect((await verify(messages[0]!.code)).status).toBe(401);
      const user = await fixture.admin.user.findUniqueOrThrow({ where: { email: input.email } });
      expect(user.status).toBe("PENDING_APPROVAL");
      expect(user.emailVerifiedAt).not.toBeNull();
      expect(await fixture.admin.session.count({ where: { userId: user.id } })).toBe(0);
    } finally {
      runtime.close();
      const user = await fixture.admin.user.findUnique({ where: { email: input.email }, select: { id: true } });
      if (user) fixture.ownCreatedUser(user.id, input.email);
    }
  });

  it("serializes competing starts and tells the losing caller the email is registered", async () => {
    const { api, messages } = service();
    const first = credentials();
    const second = { ...credentials(), email: first.email, password: "Other-Synthetic2!" };
    const results = await Promise.allSettled([startOwned(api, first), startOwned(api, second)]);
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(row => row.status === "rejected");
    expect(rejected?.status === "rejected" && rejected.reason).toMatchObject({ code: "EMAIL_ALREADY_REGISTERED" });
    const winner = results.findIndex(row => row.status === "fulfilled");
    const accepted = results[winner]!;
    if (accepted.status !== "fulfilled") throw new Error("Expected a winning registration");
    expect(messages).toHaveLength(1);
    const user = await fixture.admin.user.findUniqueOrThrow({ where: { email: first.email }, include: { registration: true } });
    expect(await verifyPassword([first, second][winner]!.password, user.passwordHash)).toBe(true);
    expect(await verifyPassword([second, first][winner]!.password, user.passwordHash)).toBe(false);
    expect(user.registration).not.toBeNull();
    expect(await fixture.admin.user.count({ where: { email: first.email } })).toBe(1);
    expect((await api.verifyEmail(accepted.value.registrationToken,
      { challengeId: messages[0]!.challengeId, code: messages[0]!.code })).verified).toBe(true);
  });
  it("isolates pending technical records and rejects login/caller-supplied application identity", async () => {
    expect(await fixture.runtime.registrationApplication.count()).toBe(0);
    await fixture.runtime.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('oak.registration_id', ${fixture.aliceApplication}, true)`;
      expect(await tx.registrationApplication.count()).toBe(0);
    });
    await fixture.asAlice(false, async (tx, identity) => {
      expect(identity.applicationId).toBe(fixture.aliceApplication);
      expect(identity.userId).toBe(fixture.alice.id);
      expect(identity.verified).toBe(false);
      expect((await tx.registrationApplication.findMany()).map(a => a.id)).toEqual([fixture.aliceApplication]);
      const login = await tx.$queryRaw<Array<{ id: string | null }>>`SELECT public.oak_current_user_id() AS id`;
      expect(login[0]?.id).toBeNull();
    });
    await expect(fixture.asUser(fixture.alice.id, async () => true)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(await fixture.runtime.registrationApplication.count()).toBe(0);
  });

  it("requires mailbox proof for personal reads and preserves self-only users while allowing scoped Admin projection", async () => {
    await fixture.admin.studentProfile.create({ data: {
      applicationId: fixture.aliceApplication, firstName: "Synthetic", surname: "Applicant",
      gender: "female", dateOfBirth: new Date("2000-01-01T00:00:00Z"), ageAtSubmission: 26,
      mobile: "9175550100", houseAndLot: "Synthetic fixture", barangay: "Fixture",
      municipality: "Taguig", province: "Metro Manila", validIdType: "school-id",
    } });
    expect(await fixture.asAlice(false, tx => tx.studentProfile.count())).toBe(0);
    await expect(fixture.asAlice(true, async () => true)).rejects.toMatchObject({ code: "REGISTRATION_EXPIRED" });
    await fixture.verifyAlice();
    expect(await fixture.asAlice(true, tx => tx.studentProfile.count())).toBe(1);
    expect(await withRegistration(fixture.bobProof.token, false, tx => tx.studentProfile.count(), fixture.runtime)).toBe(0);
    // Draft applications are not reviewable, including through the safe account function.
    expect(await fixture.asUser(fixture.actor.id, tx => tx.registrationApplication.count())).toBe(0);
    await fixture.admin.registrationApplication.update({ where: { id: fixture.aliceApplication }, data: {
      stage: "SUBMITTED", submittedAt: new Date(), submitOperationId: randomUUID(), submissionHash: "a".repeat(64),
    } });
    await fixture.asUser(fixture.actor.id, async tx => {
      expect(await tx.registrationApplication.count()).toBe(1);
      expect((await tx.user.findMany()).map(u => u.id)).toEqual([fixture.actor.id]);
      const users = await tx.$queryRaw<Array<{ id: string; email: string }>>`
        SELECT * FROM public.oak_registration_account(${fixture.aliceApplication}::uuid)`;
      expect(users).toHaveLength(1);
      expect(users[0]?.id).toBe(fixture.alice.id);
      expect(users[0]).not.toHaveProperty("passwordHash");
      expect(await tx.$queryRaw`SELECT * FROM public.oak_registration_account(${fixture.bobApplication}::uuid)`).toEqual([]);
    });
  });

  it("fails closed for unknown, revoked, expired, rotated and newly ineligible proof", async () => {
    await expect(withRegistration(createRegistrationCapability().token, false, async () => true, fixture.runtime))
      .rejects.toMatchObject({ code: "REGISTRATION_EXPIRED" });
    await fixture.admin.registrationCapability.update({ where: { tokenHash: fixture.aliceProof.tokenHash }, data: { revokedAt: new Date() } });
    await expect(fixture.asAlice(false, async () => true)).rejects.toMatchObject({ code: "REGISTRATION_EXPIRED" });
    await fixture.admin.$executeRaw`UPDATE public.registration_capabilities SET "revokedAt"=NULL,
      "createdAt"=CURRENT_TIMESTAMP-INTERVAL '2 hours',"expiresAt"=CURRENT_TIMESTAMP-INTERVAL '1 hour'
      WHERE "tokenHash"=${fixture.aliceProof.tokenHash}`;
    await expect(fixture.asAlice(false, async () => true)).rejects.toMatchObject({ code: "REGISTRATION_EXPIRED" });
    await fixture.admin.$executeRaw`UPDATE public.registration_capabilities SET
      "createdAt"=CURRENT_TIMESTAMP,"expiresAt"=CURRENT_TIMESTAMP+INTERVAL '1 hour'
      WHERE "tokenHash"=${fixture.aliceProof.tokenHash}`;
    await fixture.admin.emailVerificationChallenge.update({ where: { applicationId: fixture.aliceApplication }, data: { version: 2 } });
    await expect(fixture.asAlice(false, async () => true)).rejects.toMatchObject({ code: "REGISTRATION_EXPIRED" });
    await fixture.admin.registrationCapability.update({ where: { tokenHash: fixture.aliceProof.tokenHash }, data: { challengeVersion: 2 } });
    await fixture.admin.user.update({ where: { id: fixture.alice.id }, data: { status: "SUSPENDED" } });
    await expect(fixture.asAlice(false, async () => true)).rejects.toMatchObject({ code: "REGISTRATION_EXPIRED" });
  });

  it("denies raw proof reads, generic writes, owner escalation and anonymous function execution", async () => {
    await expect(fixture.runtime.registrationCapability.findMany()).rejects.toThrow();
    await expect(fixture.runtime.emailVerificationChallenge.findMany()).rejects.toThrow();
    await expect(fixture.asAlice(false, tx => tx.registrationApplication.update({
      where: { id: fixture.aliceApplication }, data: { status: "APPROVED", approvedAt: new Date() },
    }))).rejects.toThrow();
    const memberships = await fixture.runtime.$queryRaw<Array<{ allowed: boolean }>>`
      SELECT pg_has_role(current_user,'oak_registration_owner','MEMBER') AS allowed`;
    expect(memberships[0]?.allowed).toBe(false);
    const internal = await fixture.runtime.$queryRaw<Array<{ allowed: boolean }>>`
      SELECT has_function_privilege(current_user,p.oid,'EXECUTE') AS allowed FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='oak_registration_issue'`;
    expect(internal).toEqual([{ allowed: false }]);
    const exposed = await fixture.admin.$queryRaw<Array<{ count: bigint }>>`
      SELECT count(*) AS count FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace,
        LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
      WHERE n.nspname='public' AND p.proname IN ('oak_current_registration_id',
        'oak_set_registration_context','oak_registration_append_audit','oak_registration_account',
        'oak_registration_is_admin') AND acl.grantee=0 AND acl.privilege_type='EXECUTE'`;
    expect(exposed[0]?.count).toBe(0n);
  });

  it("enforces OTP attempt/lifetime, capability lifetime and consent constraints in SQL", async () => {
    await expect(fixture.admin.emailVerificationChallenge.update({ where: { applicationId: fixture.aliceApplication }, data: { attempts: 6 } })).rejects.toThrow();
    await expect(fixture.admin.$executeRaw`UPDATE public.email_verification_challenges
      SET "expiresAt"="issuedAt"+INTERVAL '11 minutes' WHERE "applicationId"=${fixture.aliceApplication}::uuid`).rejects.toThrow();
    await expect(fixture.admin.$executeRaw`UPDATE public.registration_capabilities
      SET "expiresAt"="createdAt"+INTERVAL '2 hours' WHERE "tokenHash"=${fixture.aliceProof.tokenHash}`).rejects.toThrow();
    await expect(fixture.admin.consentEvidence.create({ data: { applicationId: fixture.aliceApplication,
      operationId: randomUUID(), policyVersion: "registration-2026-11-06", waiver: false, fitness: true, terms: true } })).rejects.toThrow();
  });

  it("binds audit actor/target to proof and rolls back failed caller work", async () => {
    await fixture.asAlice(false, tx => appendRegistrationAudit(tx, "REGISTRATION_STARTED", { version: 1 }));
    const rows = await fixture.admin.auditLog.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.userId).toBe(fixture.alice.id);
    expect(rows[0]?.targetId).toBe(fixture.aliceApplication);
    expect(verifyAuditChain(rows).valid).toBe(true);
    await expect(fixture.asAlice(false, tx => appendRegistrationAudit(tx, "REGISTRATION_SUBMITTED", {})))
      .rejects.toMatchObject({ code: "REGISTRATION_EXPIRED" });
    await expect(fixture.asAlice(false, async tx => {
      await appendRegistrationAudit(tx, "EMAIL_VERIFICATION_REQUESTED", {});
      throw new Error("synthetic rollback");
    })).rejects.toThrow("synthetic rollback");
    expect(await fixture.admin.auditLog.count()).toBe(1);
    await expect(fixture.asAlice(false, tx => tx.$queryRaw`
      SELECT public.oak_registration_append_audit('STATUS_UPDATE',${"a".repeat(64)})`)).rejects.toThrow();
  });

  it("serializes competing applicant audit appends into one valid chain", async () => {
    await Promise.all(Array.from({ length: 6 }, (_, index) => withRegistration(
      index % 2 ? fixture.aliceProof.token : fixture.bobProof.token, false,
      tx => appendRegistrationAudit(tx, "EMAIL_VERIFICATION_REQUESTED", { sequence: index }), fixture.runtime)));
    const rows = await fixture.admin.auditLog.findMany();
    expect(rows).toHaveLength(6);
    const ordered: typeof rows = [];
    let head = "0".repeat(64);
    while (ordered.length < rows.length) {
      const next = rows.find(row => row.previousHash === head);
      expect(next).toBeDefined();
      if (!next) break;
      ordered.push(next); head = next.currentHash;
    }
    expect(verifyAuditChain(ordered)).toMatchObject({ valid: true, checkedRecords: 6 });
  });

  it("creates one pending hash-only account and recovers a lost start response without resending/replacing credentials", async () => {
    const { api, messages } = service();
    const input = credentials();
    const initial = await startOwned(api, input);
    const before = await fixture.admin.user.findUniqueOrThrow({ where: { email: input.email } });
    expect(before.status).toBe("PENDING_APPROVAL");
    expect(before.passwordHash).toMatch(/^\$argon2id\$/);
    expect(await fixture.admin.session.count({ where: { userId: before.id } })).toBe(0);
    expect(messages).toHaveLength(1);
    expect(initial.delivery).toBe("unconfirmed");
    const retried = await startOwned(api, input);
    expect(retried.registrationToken).not.toBe(initial.registrationToken);
    expect(retried.challengeId).toBe(initial.challengeId);
    expect(retried.registrationExpiresAt).toBe(initial.registrationExpiresAt);
    expect(messages).toHaveLength(1);
    expect((await fixture.admin.user.findUniqueOrThrow({ where: { id: before.id } })).passwordHash).toBe(before.passwordHash);
    await expect(api.current(initial.registrationToken)).rejects.toMatchObject({ code: "REGISTRATION_EXPIRED" });
    const verified = await api.verifyEmail(retried.registrationToken, { challengeId: retried.challengeId, code: messages[0]!.code });
    expect(verified).not.toHaveProperty("sessionToken");
    expect(verified.registrationExpiresAt).toBe(initial.registrationExpiresAt);
    expect(await api.current(verified.registrationToken)).toEqual({ next: "complete-profile", verified: true });
    const after = await fixture.admin.user.findUniqueOrThrow({ where: { id: before.id } });
    expect(after.emailVerifiedAt).not.toBeNull(); expect(after.status).toBe("PENDING_APPROVAL");
  });

  it("commits five failed code attempts and single-use verification permits only one concurrent winner", async () => {
    const { api, messages } = service();
    const input = credentials();
    const started = await startOwned(api, input);
    const wrong = messages[0]!.code === "000000" ? "000001" : "000000";
    for (let attempt = 1; attempt <= 5; attempt++) {
      await expect(api.verifyEmail(started.registrationToken, { challengeId: started.challengeId, code: wrong }))
        .rejects.toMatchObject({ code: attempt === 5 ? "VERIFICATION_LIMITED" : "INVALID_VERIFICATION_CODE" });
    }
    expect((await fixture.admin.emailVerificationChallenge.findUniqueOrThrow({ where: { id: started.challengeId } })).attempts).toBe(5);
    const second = await startOwned(api, credentials());
    const code = messages.at(-1)!.code;
    const results = await Promise.allSettled([1, 2].map(() => api.verifyEmail(second.registrationToken, { challengeId: second.challengeId, code })));
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(row => row.status === "rejected")).toHaveLength(1);
  });

  it("separates resend cooldown from expiry, rotates proof/code and enforces account issue quota", async () => {
    const { api, messages } = service();
    const input = credentials();
    const started = await startOwned(api, input);
    const operationId = randomUUID(); fixture.ownRegistrationOperation(operationId);
    await expect(api.resendCode(started.registrationToken, { operationId, challengeId: started.challengeId }))
      .rejects.toMatchObject({ code: "VERIFICATION_LIMITED" });
    const user = await fixture.admin.user.findUniqueOrThrow({ where: { email: input.email }, include: { registration: true } });
    const appId = user.registration!.id;
    await openCooldown(appId);
    const resent = await api.resendCode(started.registrationToken, { operationId, challengeId: started.challengeId });
    expect(resent.challengeId).not.toBe(started.challengeId);
    expect(resent.registrationExpiresAt).toBe(started.registrationExpiresAt);
    expect(messages).toHaveLength(2);
    await expect(api.current(started.registrationToken)).rejects.toMatchObject({ code: "REGISTRATION_EXPIRED" });
    await expect(api.verifyEmail(resent.registrationToken, { challengeId: started.challengeId, code: messages[0]!.code }))
      .rejects.toMatchObject({ code: "INVALID_VERIFICATION_CODE" });
    await openCooldown(appId);
    for (let version = 3; version <= 5; version++) await fixture.admin.emailDelivery.create({ data: {
      applicationId: appId, operationId: randomUUID(), kind: "OTP", eventVersion: version,
      idempotencyKey: `synthetic-quota/${randomUUID()}`,
    } });
    const nextOperation = randomUUID(); fixture.ownRegistrationOperation(nextOperation);
    await expect(api.resendCode(resent.registrationToken, { operationId: nextOperation, challengeId: resent.challengeId }))
      .rejects.toMatchObject({ code: "VERIFICATION_LIMITED" });
    expect(messages).toHaveLength(2);
  });

  it("reports an existing account before issuing another verification code", async () => {
    const { api, messages } = service();
    const before = await fixture.admin.user.findUniqueOrThrow({ where: { id: fixture.alice.id } });
    const input = { ...credentials(), email: before.email };
    await expect(startOwned(api, input)).rejects.toMatchObject({ code: "EMAIL_ALREADY_REGISTERED" });
    expect(messages).toHaveLength(0);
    expect((await fixture.admin.user.findUniqueOrThrow({ where: { id: before.id } })).passwordHash).toBe(before.passwordHash);
  });

  it("returns an explicit already-registered HTTP error without a verification proof", async () => {
    const { api, messages } = service();
    const runtime = createApp({ registration: api });
    try {
      const response = await request(runtime.app).post("/api/v1/registrations/start")
        .set("X-Client-Platform", "mobile").send({ ...credentials(), email: fixture.alice.id + "@example.test" });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe("EMAIL_ALREADY_REGISTERED");
      expect(response.body).not.toHaveProperty("registrationToken");
      expect(messages).toHaveLength(0);
    } finally {
      runtime.close();
    }
  });
  it("records provider failure without a false sent response or an account-existence signal", async () => {
    const { api } = service(true);
    const input = credentials();
    const started = await startOwned(api, input);
    expect(started.delivery).toBe("unconfirmed");
    const user = await fixture.admin.user.findUniqueOrThrow({ where: { email: input.email }, include: { registration: true } });
    const delivery = await fixture.admin.emailDelivery.findFirstOrThrow({ where: { applicationId: user.registration!.id } });
    expect(delivery.state).toBe("FAILED"); expect(delivery.acceptedAt).toBeNull();
    expect(delivery.reasonCode).toBe("PROVIDER_UNAVAILABLE");
    expect(await api.current(started.registrationToken)).toEqual({ next: "verify-email", verified: false });
  });

  it("binds HMAC to account/application/challenge and rejects missing key configuration", () => {
    expect(() => createOtpTools("short")).toThrow("configured privately");
    const tools = createOtpTools("d".repeat(64));
    const challenge = randomUUID();
    const a = tools.digest(fixture.alice.id, fixture.aliceApplication, challenge, "012345");
    expect(a).not.toBe(tools.digest(fixture.bob.id, fixture.aliceApplication, challenge, "012345"));
    expect(a).not.toBe(tools.digest(fixture.alice.id, fixture.bobApplication, challenge, "012345"));
    expect(a).not.toBe(tools.digest(fixture.alice.id, fixture.aliceApplication, randomUUID(), "012345"));
  });
});
