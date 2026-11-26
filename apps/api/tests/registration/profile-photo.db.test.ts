import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "../scheduling/helpers.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createStudentProfilePhotoService } from "../../src/modules/student-profile/student-profile-photo.js";

const fixture = createSecurityDatabase();
const bytes = Buffer.alloc(5120, 7);
const checksum = createHash("sha256").update(bytes).digest("hex");
async function source(state: "ATTACHED" | "READY" = "ATTACHED", slot: "PHOTO_2X2" | "VALID_ID" = "PHOTO_2X2") {
  await schedulingFixture(fixture);
  const enrollment = await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { userId: fixture.alice.id } });
  const consent = await fixture.admin.consentEvidence.create({ data: { applicationId: enrollment.applicationId,
    operationId: randomUUID(), policyVersion: "registration-2026-11-06", waiver: true, fitness: true, terms: true } });
  const id = randomUUID();
  const document = await fixture.admin.registrationDocument.create({ data: { id, applicationId: enrollment.applicationId,
    consentId: consent.id, operationId: randomUUID(), slot, state, objectKey: `${enrollment.applicationId}/${id}.png`,
    mimeType: "image/png", byteSize: bytes.length, width: 400, height: 400, checksum } });
  return { document, applicationId: enrollment.applicationId };
}
const lookup = (userId: string) => fixture.asUser(userId, tx => tx.$queryRaw<Array<{ photo: unknown }>>`SELECT public.oak_student_profile_photo() AS photo`);

describe("private own submitted profile photo", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());
  it("exposes only the current Student's attached photo, with no foreign-owner selector", async () => {
    const { document } = await source();
    expect((await lookup(fixture.alice.id))[0]?.photo).toMatchObject({ id: document.id, studentId: fixture.alice.id });
    expect((await lookup(fixture.bob.id))[0]?.photo).toBeNull();
    await expect(lookup(fixture.actor.id)).rejects.toThrow();
    // Existing registration_admin_read RLS hides rows from unscoped/Student direct reads.
    expect(await fixture.runtime.registrationDocument.findMany()).toEqual([]);
    expect(await fixture.asUser(fixture.alice.id, tx => tx.registrationDocument.findMany())).toEqual([]);
    expect(await fixture.asUser(fixture.bob.id, tx => tx.registrationDocument.findMany())).toEqual([]);
  });
  it.each([["READY", "PHOTO_2X2"], ["ATTACHED", "VALID_ID"]] as const)("does not substitute %s %s for a profile photo", async (state, slot) => {
    await source(state, slot); expect((await lookup(fixture.alice.id))[0]?.photo).toBeNull();
  });
  it("downloads verified bytes outside the transaction and rejects corrupted provider content", async () => {
    const { document } = await source();
    const download = vi.fn(async () => ({ bytes, mimeType: "image/png" as const }));
    const storage = { upload: async () => {}, remove: async () => {}, download };
    const service = createStudentProfilePhotoService({ storage, client: fixture.runtime });
    const token = (await createSession(fixture.alice.id, {}, fixture.runtime)).sessionToken;
    expect((await service.content(token))?.bytes).toEqual(bytes);
    expect(download).toHaveBeenCalledWith(document.objectKey);
    download.mockResolvedValueOnce({ bytes: Buffer.alloc(5120, 8), mimeType: "image/png" });
    await expect(service.content(token)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });
  it("fails closed when the current registration changes during storage I/O", async () => {
    const { applicationId } = await source();
    const storage = { upload: async () => {}, remove: async () => {}, download: async () => {
      await fixture.admin.registrationApplication.update({ where: { id: applicationId }, data: { currentUserId: null } });
      return { bytes, mimeType: "image/png" as const };
    } };
    const service = createStudentProfilePhotoService({ storage, client: fixture.runtime });
    const token = (await createSession(fixture.alice.id, {}, fixture.runtime)).sessionToken;
    await expect(service.content(token)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });
});
