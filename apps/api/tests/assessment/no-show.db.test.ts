import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { recordAssessmentDecision } from "../../src/modules/assessment/assessment.service.js";
import { sendPendingAssessmentNotification } from "../../src/modules/assessment/notifications.service.js";
import type { AssessmentEmailSender } from "../../src/lib/email.js";

const fixture = createSecurityDatabase();
let applicationId: string;
const decision = () => ({
  decision: "REJECT" as const, noShow: true as const, confirmed: true as const, operationId: randomUUID(), version: 1,
});

describe("missed trial assessment", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => {
    await fixture.reset();
    applicationId = randomUUID();
    await fixture.admin.user.update({ where: { id: fixture.alice.id }, data: { status: "PENDING_APPROVAL" } });
    await fixture.admin.registrationApplication.create({ data: {
      id: applicationId, userId: fixture.alice.id, studentType: "NEW_WHITE_BELT",
      stage: "SUBMITTED", status: "FREE_TRIAL_SCHEDULED", startOperationId: randomUUID(),
      submitOperationId: randomUUID(), submittedAt: new Date(), submissionHash: "a".repeat(64),
    } });
    await fixture.admin.trialAssessment.create({ data: {
      applicationId, operationId: randomUUID(), scheduledBy: fixture.actor.id, capacity: 10,
      startsAt: new Date(Date.now() - 7_200_000), endsAt: new Date(Date.now() - 3_600_000),
    } });
  });
  afterAll(() => fixture.close());

  it("rejects without ratings or comments and emails the recorded reason", async () => {
    const input = decision();
    const saved = await fixture.asUser(fixture.actor.id, tx =>
      recordAssessmentDecision(tx, applicationId, input, fixture.actor.id));
    expect(saved.status).toBe("Rejected");
    const trial = await fixture.admin.trialAssessment.findUniqueOrThrow({ where: { applicationId } });
    expect(trial.noShow).toBe(true);
    expect(trial.decisionNote).toBeNull();
    expect(await fixture.admin.freeTrialAssessmentResult.count({ where: { applicationId } })).toBe(0);
    const sender = vi.fn<AssessmentEmailSender>().mockResolvedValue({ providerId: randomUUID() });
    await fixture.asUser(fixture.actor.id, tx =>
      sendPendingAssessmentNotification(tx, saved.delivery.id, fixture.actor.id, sender, applicationId));
    expect(sender.mock.calls[0]?.[0].text).toContain("Did not attend");
    expect(sender.mock.calls[0]?.[0].text).toContain("register again");
  });

  it("preserves optional comments and rejects changed-operation replays", async () => {
    const input = { ...decision(), reason: "Synthetic optional note" };
    const save = () => fixture.asUser(fixture.actor.id, tx =>
      recordAssessmentDecision(tx, applicationId, input, fixture.actor.id));
    const first = await save();
    expect((await save()).delivery.id).toBe(first.delivery.id);
    expect((await fixture.admin.trialAssessment.findUniqueOrThrow({ where: { applicationId } })).decisionNote).toBe(input.reason);
    await expect(fixture.asUser(fixture.actor.id, tx => recordAssessmentDecision(tx, applicationId,
      { ...input, reason: "Changed note" }, fixture.actor.id))).rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
  });

  it("blocks no-show decisions until the assessment ends", async () => {
    await fixture.admin.trialAssessment.update({ where: { applicationId }, data: {
      endsAt: new Date(Date.now() + 3_600_000),
    } });
    await expect(fixture.asUser(fixture.actor.id, tx =>
      recordAssessmentDecision(tx, applicationId, decision(), fixture.actor.id)))
      .rejects.toMatchObject({ code: "REGISTRATION_CONFLICT" });
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { id: applicationId } })).status)
      .toBe("FREE_TRIAL_SCHEDULED");
  });
});
