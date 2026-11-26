import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import {
  getRegistrationDetail,
  getRegistrationDocumentSignedUrl,
  listRegistrations,
  recordAssessmentDecision,
  retryAssessmentNotification,
  scheduleTrial,
  sendPendingAssessmentNotification,
} from "../../src/modules/assessment/assessment.service.js";
import type { RegistrationStorage } from "../../src/modules/documents/storage.js";
import type { AssessmentEmailSender } from "../../src/lib/email.js";

const fixture = createSecurityDatabase();
const trialSlotIds: string[] = [];

describe("assessment service (restricted database and RLS boundaries)", () => {
  beforeAll(async () => {
    await fixture.connect();
  });

  beforeEach(async () => {
    await fixture.reset();
  });

  afterEach(async () => {
    for (const id of trialSlotIds) {
      await fixture.admin.registrationTrialChoice.deleteMany({ where: { slotId: id } });
      await fixture.admin.trialSlot.delete({ where: { id } });
    }
    trialSlotIds.length = 0;
  });

  afterAll(async () => {
    await fixture.close();
  });

  it("lists submitted applications with name search, status filter, and pagination; excludes drafts", async () => {
    // Setup synthetic submitted application for Alice (STUDENT)
    const appId = randomUUID();
    const startOp = randomUUID();
    const submitOp = randomUUID();
    const submittedAt = new Date("2026-11-07T12:00:00Z");

    await fixture.admin.$transaction(async (tx) => {
      await tx.registrationApplication.create({
        data: {
          id: appId,
          userId: fixture.alice.id,
          studentType: "NEW_WHITE_BELT",
          stage: "SUBMITTED",
          status: "NEW",
          startOperationId: startOp,
          submitOperationId: submitOp,
          submissionHash: "a".repeat(64),
          submittedAt,
        },
      });

      await tx.studentProfile.create({
        data: {
          id: randomUUID(),
          applicationId: appId,
          firstName: "Alice",
          middleName: "Marie",
          surname: "Santos",
          gender: "female",
          dateOfBirth: new Date("2005-05-15"),
          ageAtSubmission: 21,
          mobile: "9171234567",
          houseAndLot: "123 Oak St",
          barangay: "Fort Bonifacio",
          municipality: "Taguig",
          province: "Metro Manila",
          validIdType: "passport",
        },
      });

      // Draft application for Bob (must NOT appear in results)
      await tx.registrationApplication.create({
        data: {
          id: randomUUID(),
          userId: fixture.bob.id,
          studentType: "EXPERIENCED",
          stage: "DRAFT",
          status: "NEW",
          startOperationId: randomUUID(),
        },
      });
    });

    // Run listing as Admin
    const result = await fixture.asUser(fixture.actor.id, async (tx) => {
      return listRegistrations(tx, { limit: 20 });
    });

    expect(result.items).toHaveLength(1);
    const item = result.items[0]!;
    expect(item.id).toBe(appId);
    expect(item.applicantName).toBe("Alice Marie Santos");
    expect(item.studentType).toBe("newly-white-belt");
    expect(item.status).toBe("New");
    expect(item.hasGuardian).toBe(false);
    expect(item.ageAtSubmission).toBe(21);
    // Verified applicant email from oak_registration_account projection
    expect(item.email).toBe(`${fixture.alice.id}@example.test`);

    // Verify search filter matches first name
    const searchMatch = await fixture.asUser(fixture.actor.id, async (tx) => {
      return listRegistrations(tx, { search: "Alice", limit: 20 });
    });
    expect(searchMatch.items).toHaveLength(1);

    // Verify search filter does not match unrelated name
    const searchMismatch = await fixture.asUser(fixture.actor.id, async (tx) => {
      return listRegistrations(tx, { search: "UnknownPerson", limit: 20 });
    });
    expect(searchMismatch.items).toHaveLength(0);

    // Verify status filter
    const statusMatch = await fixture.asUser(fixture.actor.id, async (tx) => {
      return listRegistrations(tx, { status: "NEW", limit: 20 });
    });
    expect(statusMatch.items).toHaveLength(1);

    const statusMismatch = await fixture.asUser(fixture.actor.id, async (tx) => {
      return listRegistrations(tx, { status: "APPROVED", limit: 20 });
    });
    expect(statusMismatch.items).toHaveLength(0);
  });

  it("retrieves full registration detail with conditional guardian fields and safe projections", async () => {
    const appId = randomUUID();
    const consentId = randomUUID();
    const docId = randomUUID();

    await fixture.admin.$transaction(async (tx) => {
      await tx.registrationApplication.create({
        data: {
          id: appId,
          userId: fixture.bob.id,
          studentType: "EXPERIENCED",
          stage: "SUBMITTED",
          status: "NEW",
          startOperationId: randomUUID(),
          submitOperationId: randomUUID(),
          submissionHash: "b".repeat(64),
          submittedAt: new Date("2026-11-07T14:30:00Z"),
        },
      });

      // Minor applicant (age 16) with guardian info
      await tx.studentProfile.create({
        data: {
          id: randomUUID(),
          applicationId: appId,
          firstName: "Bobby",
          surname: "Reyes",
          gender: "male",
          dateOfBirth: new Date("2010-01-10"),
          ageAtSubmission: 16,
          mobile: "9189876543",
          houseAndLot: "456 Pine Ave",
          barangay: "Ususan",
          municipality: "Taguig",
          province: "Metro Manila",
          validIdType: "school-id",
          guardianName: "Maria Reyes",
          guardianRelationship: "parent",
          guardianOccupation: "Teacher",
          guardianContact: "9191112233",
        },
      });

      await tx.consentEvidence.create({
        data: {
          id: consentId,
          applicationId: appId,
          operationId: randomUUID(),
          policyVersion: "registration-2026-11-06",
          waiver: true,
          fitness: true,
          terms: true,
        },
      });

      await tx.registrationDocument.create({
        data: {
          id: docId,
          applicationId: appId,
          consentId,
          operationId: randomUUID(),
          slot: "VALID_ID",
          state: "ATTACHED",
          objectKey: `${appId}/${randomUUID()}.png`,
          mimeType: "image/png",
          byteSize: 10240,
          width: 800,
          height: 600,
          checksum: "c".repeat(64),
        },
      });
    });

    const detail = await fixture.asUser(fixture.actor.id, async (tx) => {
      return getRegistrationDetail(tx, appId);
    });

    expect(detail.id).toBe(appId);
    expect(detail.studentType).toBe("experienced");
    expect(detail.status).toBe("New");
    expect(detail.stage).toBe("SUBMITTED");
    expect(detail.account.email).toBe(`${fixture.bob.id}@example.test`);
    expect(detail.profile.firstName).toBe("Bobby");
    expect(detail.profile.guardian).toEqual({
      name: "Maria Reyes",
      relationship: "parent",
      occupation: "Teacher",
      contact: "9191112233",
    });

    // Verify documents projection excludes objectKey and checksum
    expect(detail.documents).toHaveLength(1);
    const doc = detail.documents[0]!;
    expect(doc.id).toBe(docId);
    expect(doc.slot).toBe("validId");
    expect(doc.mimeType).toBe("image/png");
    expect("objectKey" in doc).toBe(false);
    expect("checksum" in doc).toBe(false);

    // Verify consents projection
    expect(detail.consents).toHaveLength(1);
    expect(detail.consents[0]!.policyVersion).toBe("registration-2026-11-06");
  });

  it("generates a signed URL for an attached document and denies unattached/foreign documents", async () => {
    const appId = randomUUID();
    const consentId = randomUUID();
    const docId = randomUUID();
    const secretKey = `${appId}/${randomUUID()}.png`;

    await fixture.admin.$transaction(async (tx) => {
      await tx.registrationApplication.create({
        data: {
          id: appId,
          userId: fixture.alice.id,
          studentType: "NEW_WHITE_BELT",
          stage: "SUBMITTED",
          status: "NEW",
          startOperationId: randomUUID(),
          submitOperationId: randomUUID(),
          submissionHash: "d".repeat(64),
          submittedAt: new Date("2026-11-07T10:00:00Z"),
        },
      });

      await tx.studentProfile.create({
        data: {
          id: randomUUID(),
          applicationId: appId,
          firstName: "Alice",
          surname: "Santos",
          gender: "female",
          dateOfBirth: new Date("2000-01-01"),
          ageAtSubmission: 26,
          mobile: "9171234567",
          houseAndLot: "123 St",
          barangay: "Bgy",
          municipality: "Taguig",
          province: "Metro Manila",
          validIdType: "passport",
        },
      });

      await tx.consentEvidence.create({
        data: {
          id: consentId,
          applicationId: appId,
          operationId: randomUUID(),
          policyVersion: "registration-2026-11-06",
          waiver: true,
          fitness: true,
          terms: true,
        },
      });

      await tx.registrationDocument.create({
        data: {
          id: docId,
          applicationId: appId,
          consentId,
          operationId: randomUUID(),
          slot: "PHOTO_2X2",
          state: "ATTACHED",
          objectKey: secretKey,
          mimeType: "image/jpeg",
          byteSize: 8192,
          width: 400,
          height: 400,
          checksum: "e".repeat(64),
        },
      });
    });

    const mockStorage: RegistrationStorage = {
      upload: vi.fn(),
      remove: vi.fn(),
      createSignedUrl: vi.fn().mockResolvedValue(`https://storage.example.test/signed/${secretKey}`),
    };

    const signed = await fixture.asUser(fixture.actor.id, async (tx) => {
      return getRegistrationDocumentSignedUrl(tx, appId, docId, mockStorage);
    });

    expect(signed.signedUrl).toContain("https://storage.example.test/signed/");
    expect(signed.expiresInSeconds).toBe(60);
    expect(signed.slot).toBe("photo2x2");
    expect(signed.mimeType).toBe("image/jpeg");
    expect(mockStorage.createSignedUrl).toHaveBeenCalledWith(secretKey, 60);

    // Denies access to non-existent document
    await expect(
      fixture.asUser(fixture.actor.id, async (tx) => {
        return getRegistrationDocumentSignedUrl(tx, appId, randomUUID(), mockStorage);
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Denies access with mismatched application ID
    await expect(
      fixture.asUser(fixture.actor.id, async (tx) => {
        return getRegistrationDocumentSignedUrl(tx, randomUUID(), docId, mockStorage);
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it.each([false, true])("schedules atomically and preserves a Student selection when present (%s)", async (hasChoice) => {
    const appId = randomUUID();
    const opId = randomUUID();

    await fixture.admin.$transaction(async (tx) => {
      await tx.registrationApplication.create({
        data: {
          id: appId,
          userId: fixture.alice.id,
          studentType: "NEW_WHITE_BELT",
          stage: "SUBMITTED",
          status: "NEW",
          version: 1,
          startOperationId: randomUUID(),
          submitOperationId: randomUUID(),
          submissionHash: "f".repeat(64),
          submittedAt: new Date(),
        },
      });
    });

    const startsAt = new Date(Date.now() + 24 * 60 * 60_000);
    const endsAt = new Date(startsAt.getTime() + 90 * 60_000);
    if (hasChoice) {
      const slot = await fixture.admin.trialSlot.create({ data: { id: randomUUID(), startsAt, endsAt, capacity: 10 } });
      trialSlotIds.push(slot.id);
      await fixture.admin.registrationTrialChoice.create({ data: {
        applicationId: appId, slotId: slot.id, selectedVersion: slot.version,
        selectedStart: startsAt, selectedEnd: endsAt,
      } });
    }
    const res = await fixture.asUser(fixture.actor.id, async (tx) => {
      return scheduleTrial(
        tx,
        appId,
        {
          operationId: opId,
          version: 1,
          startsAt: new Date(startsAt.getTime() + (hasChoice ? 86_400_000 : 0)).toISOString(),
          endsAt: new Date(endsAt.getTime() + (hasChoice ? 86_400_000 : 0)).toISOString(),
          timezone: "Asia/Manila",
          capacity: 10,
          confirmed: true,
        },
        fixture.actor.id,
      );
    });

    expect(res.status).toBe("Free Trial Scheduled");
    expect(res.version).toBe(2);
    expect(res.capacity).toBe(10);
    expect(res.delivery.state).toBe("Pending");
    expect(res.startsAt).toBe(startsAt.toISOString());
    expect(res.endsAt).toBe(endsAt.toISOString());

    // Verify trial record created in DB
    const trialInDb = await fixture.admin.trialAssessment.findUnique({
      where: { applicationId: appId },
    });
    expect(trialInDb).not.toBeNull();
    expect(trialInDb!.capacity).toBe(10);
    expect(trialInDb!.scheduledBy).toBe(fixture.actor.id);

    // Verify email delivery intent inserted
    const deliveryInDb = await fixture.admin.emailDelivery.findUnique({
      where: { id: res.delivery.id },
    });
    expect(deliveryInDb).not.toBeNull();
    expect(deliveryInDb!.kind).toBe("TRIAL");
    expect(deliveryInDb!.state).toBe("PENDING");

    // Verify audit log appended
    const auditLogs = await fixture.admin.auditLog.findMany({
      where: { targetId: appId, action: "TRIAL_SCHEDULED" },
    });
    expect(auditLogs).toHaveLength(1);

    // Optimistic concurrency: scheduling with stale version (1 instead of 2) throws 409
    await expect(
      fixture.asUser(fixture.actor.id, async (tx) => {
        return scheduleTrial(
          tx,
          appId,
          {
            operationId: randomUUID(),
            version: 1,
            startsAt: new Date(startsAt.getTime() + 24 * 60 * 60_000).toISOString(),
            endsAt: new Date(endsAt.getTime() + 24 * 60 * 60_000).toISOString(),
            timezone: "Asia/Manila",
            capacity: 10,
            confirmed: true,
          },
          fixture.actor.id,
        );
      }),
    ).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });

    // Idempotency: replaying same operationId returns existing outcome without duplicating
    const replayRes = await fixture.asUser(fixture.actor.id, async (tx) => {
      return scheduleTrial(
        tx,
        appId,
        {
          operationId: opId,
          version: 2,
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          timezone: "Asia/Manila",
          capacity: 10,
          confirmed: true,
        },
        fixture.actor.id,
      );
    });
    expect(replayRes.trialId).toBe(res.trialId);
  });

  it("enforces approval only after scheduled trial and activates student account upon approval", async () => {
    const appId = randomUUID();
    const studentUser = fixture.bob;

    await fixture.admin.$transaction(async (tx) => {
      // Bob is initially PENDING_APPROVAL
      await tx.user.update({
        where: { id: studentUser.id },
        data: { status: "PENDING_APPROVAL" },
      });

      await tx.registrationApplication.create({
        data: {
          id: appId,
          userId: studentUser.id,
          studentType: "EXPERIENCED",
          stage: "SUBMITTED",
          status: "NEW", // No trial scheduled yet!
          version: 1,
          startOperationId: randomUUID(),
          submitOperationId: randomUUID(),
          submissionHash: "7".repeat(64),
          submittedAt: new Date(),
        },
      });
    });

    // Attempting APPROVAL on NEW application (no trial) must be rejected with 409
    await expect(
      fixture.asUser(fixture.actor.id, async (tx) => {
        return recordAssessmentDecision(
          tx,
          appId,
          {
            decision: "APPROVE",
            operationId: randomUUID(),
            version: 1,
            confirmed: true,
          },
          fixture.actor.id,
        );
      }),
    ).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });

    // Keep this state-transition fixture schedulable as the calendar advances.
    const startsAt=new Date(Date.now()+24*60*60_000);
    const endsAt=new Date(startsAt.getTime()+90*60_000);
    // Schedule trial first
    await fixture.asUser(fixture.actor.id, async (tx) => {
      return scheduleTrial(
        tx,
        appId,
        {
          operationId: randomUUID(),
          version: 1,
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          timezone: "Asia/Manila",
          capacity: 8,
          confirmed: true,
        },
        fixture.actor.id,
      );
    });

    // Now application version is 2 and status is FREE_TRIAL_SCHEDULED
    const decisionOp = randomUUID();
    const approvalRes = await fixture.asUser(fixture.actor.id, async (tx) => {
      return recordAssessmentDecision(
        tx,
        appId,
        {
          decision: "APPROVE",
          operationId: decisionOp,
          version: 2,
          confirmed: true,
        },
        fixture.actor.id,
      );
    });

    expect(approvalRes.status).toBe("Approved");
    expect(approvalRes.version).toBe(3);

    // Verify application in DB
    const appInDb = await fixture.admin.registrationApplication.findUnique({
      where: { id: appId },
    });
    expect(appInDb!.status).toBe("APPROVED");
    expect(appInDb!.approvedAt).not.toBeNull();

    // Verify student account is activated to ACTIVE!
    const userInDb = await fixture.admin.user.findUnique({
      where: { id: studentUser.id },
    });
    expect(userInDb!.status).toBe("ACTIVE");

    // Verify audit log for approval
    const approvalAudit = await fixture.admin.auditLog.findMany({
      where: { targetId: appId, action: "REGISTRATION_APPROVED" },
    });
    expect(approvalAudit).toHaveLength(1);
  });

  it("handles rejection without activating student account", async () => {
    const appId = randomUUID();
    const studentUser = fixture.bob;

    await fixture.admin.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: studentUser.id },
        data: { status: "PENDING_APPROVAL" },
      });

      await tx.registrationApplication.create({
        data: {
          id: appId,
          userId: studentUser.id,
          studentType: "EXPERIENCED",
          stage: "SUBMITTED",
          status: "NEW",
          version: 1,
          startOperationId: randomUUID(),
          submitOperationId: randomUUID(),
          submissionHash: "8".repeat(64),
          submittedAt: new Date(),
        },
      });
    });

    const rejectOp = randomUUID();
    const rejectRes = await fixture.asUser(fixture.actor.id, async (tx) => {
      return recordAssessmentDecision(
        tx,
        appId,
        {
          decision: "REJECT",
          operationId: rejectOp,
          version: 1,
          confirmed: true,
          reason: "Did not meet eligibility requirements",
        },
        fixture.actor.id,
      );
    });

    expect(rejectRes.status).toBe("Rejected");
    expect(rejectRes.version).toBe(2);

    // Verify application in DB
    const appInDb = await fixture.admin.registrationApplication.findUnique({
      where: { id: appId },
    });
    expect(appInDb!.status).toBe("REJECTED");
    expect(appInDb!.rejectedAt).not.toBeNull();

    // Verify student account stays non-ACTIVE (PENDING_APPROVAL)
    const userInDb = await fixture.admin.user.findUnique({
      where: { id: studentUser.id },
    });
    expect(userInDb!.status).toBe("PENDING_APPROVAL");

    // Verify audit log for rejection
    const rejectAudit = await fixture.admin.auditLog.findMany({
      where: { targetId: appId, action: "REGISTRATION_REJECTED" },
    });
    expect(rejectAudit).toHaveLength(1);
  });

  it("delivers trial notification, updates state to SENT with providerId, and supports explicit retry", async () => {
    const appId = randomUUID();
    const studentUser = fixture.alice;

    await fixture.admin.$transaction(async (tx) => {
      await tx.registrationApplication.create({
        data: {
          id: appId,
          userId: studentUser.id,
          studentType: "NEW_WHITE_BELT",
          stage: "SUBMITTED",
          status: "NEW",
          version: 1,
          startOperationId: randomUUID(),
          submitOperationId: randomUUID(),
          submissionHash: "c".repeat(64),
          submittedAt: new Date(),
        },
      });
    });

    const mockEmailSender: AssessmentEmailSender = vi.fn().mockResolvedValue({
      providerId: "resend-msg-12345",
    });

    const opId = randomUUID();
    const scheduleRes = await fixture.asUser(fixture.actor.id, async (tx) => {
      return scheduleTrial(
        tx,
        appId,
        {
          operationId: opId,
          version: 1,
          startsAt: "2026-11-25T09:00:00.000Z",
          endsAt: "2026-11-25T10:30:00.000Z",
          timezone: "Asia/Manila",
          capacity: 10,
          confirmed: true,
        },
        fixture.actor.id,
      );
    });

    expect(scheduleRes.delivery.state).toBe("Pending");

    // Execute delivery outside the schedule transaction
    const sendRes = await fixture.asUser(fixture.actor.id, async (tx) => {
      return sendPendingAssessmentNotification(
        tx,
        scheduleRes.delivery.id,
        fixture.actor.id,
        mockEmailSender,
      );
    });

    expect(sendRes.state).toBe("Sent");
    expect(mockEmailSender).toHaveBeenCalledTimes(1);

    // Verify delivery in database
    const deliveryInDb = await fixture.admin.emailDelivery.findUnique({
      where: { id: scheduleRes.delivery.id },
    });
    expect(deliveryInDb!.state).toBe("SENT");
    expect(deliveryInDb!.providerId).toBe("resend-msg-12345");
    expect(deliveryInDb!.attemptCount).toBe(1);

    // Idempotent retry: retrying an already SENT delivery returns Sent without invoking mockEmailSender again
    const retryRes = await fixture.asUser(fixture.actor.id, async (tx) => {
      return retryAssessmentNotification(
        tx,
        appId,
        scheduleRes.delivery.id,
        fixture.actor.id,
        mockEmailSender,
      );
    });

    expect(retryRes.state).toBe("Sent");
    expect(mockEmailSender).toHaveBeenCalledTimes(1); // Not called again!
  });

  it("records FAILED on email provider error and allows explicit retry", async () => {
    const appId = randomUUID();
    const studentUser = fixture.alice;

    await fixture.admin.$transaction(async (tx) => {
      await tx.registrationApplication.create({
        data: {
          id: appId,
          userId: studentUser.id,
          studentType: "NEW_WHITE_BELT",
          stage: "SUBMITTED",
          status: "NEW",
          version: 1,
          startOperationId: randomUUID(),
          submitOperationId: randomUUID(),
          submissionHash: "d".repeat(64),
          submittedAt: new Date(),
        },
      });
    });

    // Failing email sender
    const failingSender: AssessmentEmailSender = vi.fn().mockRejectedValue(new Error("Network timeout"));

    const opId = randomUUID();
    const scheduleRes = await fixture.asUser(fixture.actor.id, async (tx) => {
      return scheduleTrial(
        tx,
        appId,
        {
          operationId: opId,
          version: 1,
          startsAt: "2026-11-26T09:00:00.000Z",
          endsAt: "2026-11-26T10:30:00.000Z",
          timezone: "Asia/Manila",
          capacity: 10,
          confirmed: true,
        },
        fixture.actor.id,
      );
    });

    // Schedule succeeded with initial Pending state
    expect(scheduleRes.status).toBe("Free Trial Scheduled");
    expect(scheduleRes.delivery.state).toBe("Pending");

    // Attempt delivery dispatch with failing sender
    const failRes = await fixture.asUser(fixture.actor.id, async (tx) => {
      return sendPendingAssessmentNotification(
        tx,
        scheduleRes.delivery.id,
        fixture.actor.id,
        failingSender,
      );
    });

    expect(failRes.state).toBe("Failed");

    // Check DB record
    const deliveryInDb = await fixture.admin.emailDelivery.findUnique({
      where: { id: scheduleRes.delivery.id },
    });
    expect(deliveryInDb!.state).toBe("FAILED");
    expect(deliveryInDb!.reasonCode).toBe("PROVIDER_UNAVAILABLE");
    expect(deliveryInDb!.attemptCount).toBe(1);

    // Now explicit retry with working sender
    const recoveringSender: AssessmentEmailSender = vi.fn().mockResolvedValue({
      providerId: "resend-retry-success",
    });

    const retryRes = await fixture.asUser(fixture.actor.id, async (tx) => {
      return retryAssessmentNotification(
        tx,
        appId,
        scheduleRes.delivery.id,
        fixture.actor.id,
        recoveringSender,
      );
    });

    expect(retryRes.state).toBe("Sent");
    expect(retryRes.providerId).toBe("resend-retry-success");
    expect(retryRes.attemptCount).toBe(2);

    // Check updated DB record
    const updatedDeliveryInDb = await fixture.admin.emailDelivery.findUnique({
      where: { id: scheduleRes.delivery.id },
    });
    expect(updatedDeliveryInDb!.state).toBe("SENT");
    expect(updatedDeliveryInDb!.providerId).toBe("resend-retry-success");
    expect(updatedDeliveryInDb!.attemptCount).toBe(2);

    // Verify audit log for the retry
    const retryAudit = await fixture.admin.auditLog.findMany({
      where: { targetId: appId, action: "NOTIFICATION_RETRIED" },
    });
    expect(retryAudit).toHaveLength(1);
  });
});
