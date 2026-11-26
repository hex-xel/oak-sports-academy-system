import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import sharp from "sharp";
import { parseRegistrationStorageEnv } from "../src/config/registration-storage-env.js";
import { hashPassword } from "../src/modules/auth/password.service.js";
import { validateRegistrationImage } from "../src/modules/documents/image-validation.js";
import { createPrivateRegistrationStorage } from "../src/modules/documents/storage.js";

async function seed(): Promise<void> {
  const url = process.env.DEV_RETENTION_SEED_DATABASE_URL;
  if (process.env.NODE_ENV !== "development" || process.env.DEV_RETENTION_CLEANUP_ENABLED !== "true" ||
    process.argv[2] !== "--seed-isolated-development" || !url) {
    throw new Error("Explicit isolated development seed configuration is required.");
  }
  const db = new PrismaClient({ datasourceUrl: url });
  const storage = createPrivateRegistrationStorage(parseRegistrationStorageEnv());
  const userId = randomUUID();
  const applicationId = randomUUID();
  const caseId = randomUUID();
  const documents = [
    { id: randomUUID(), slot: "PHOTO_2X2" as const },
    { id: randomUUID(), slot: "VALID_ID" as const },
  ];
  const uploaded: string[] = [];

  try {
    const png = await sharp(randomBytes(400 * 400 * 3), {
      raw: { width: 400, height: 400, channels: 3 },
    }).png().toBuffer();
    const image = await validateRegistrationImage({ bytes: png, mimeType: "image/png", fileName: "fixture.png" });
    const passwordHash = await hashPassword(randomUUID());
    const approvedAt = new Date(Date.now() - 38 * 24 * 60 * 60 * 1000);
    const email = `retention-${userId}@example.invalid`;

    for (const document of documents) {
      const key = `${applicationId}/${document.id}.png`;
      uploaded.push(key);
      await storage.upload(key, image);
    }

    await db.$transaction(async tx => {
      await tx.user.create({ data: { id: userId, email, passwordHash, status: "ACTIVE", emailVerifiedAt: approvedAt } });
      await tx.registrationApplication.create({ data: {
        id: applicationId, userId, studentType: "NEW_WHITE_BELT", stage: "SUBMITTED", status: "APPROVED",
        startOperationId: randomUUID(), submitOperationId: randomUUID(),
        submissionHash: createHash("sha256").update(caseId).digest("hex"),
        submittedAt: approvedAt, approvedAt,
      } });
      await tx.studentProfile.create({ data: {
        applicationId, firstName: "Retention", surname: "Fixture", gender: "female",
        dateOfBirth: new Date("1990-01-01T00:00:00Z"), ageAtSubmission: approvedAt.getUTCFullYear() - 1990,
        mobile: "9000000000", houseAndLot: "Development fixture", barangay: "Fixture",
        municipality: "Fixture", province: "Fixture", validIdType: "school-id",
      } });
      const consent = await tx.consentEvidence.create({ data: {
        applicationId, operationId: randomUUID(), policyVersion: "registration-2026-11-06",
        terms: true, waiver: true, fitness: true,
      } });
      await tx.registrationDocument.createMany({ data: documents.map(document => ({
        ...document, applicationId, consentId: consent.id, operationId: randomUUID(), state: "ATTACHED" as const,
        objectKey: `${applicationId}/${document.id}.png`, mimeType: image.mimeType, byteSize: image.byteSize,
        width: image.width, height: image.height, checksum: image.checksum,
      })) });
      await tx.$executeRaw`INSERT INTO public.dev_retention_cases (id, application_id)
        VALUES (${caseId}::uuid, ${applicationId}::uuid)`;
    });

    console.log(`Development retention case: ${caseId}`);
    console.log(`Registration application: ${applicationId}`);
  } catch (error) {
    // Remove staged objects only when we can verify the fixture never committed.
    const committed = await db.registrationApplication.findUnique({
      where: { id: applicationId }, select: { id: true },
    }).then(Boolean).catch(() => true);
    if (!committed) await Promise.allSettled(uploaded.map(key => storage.remove(key)));
    console.error(`Could not finish seeding development case ${caseId}. Application ${applicationId}. Staged file attempts: ${uploaded.length}.`);
    throw error;
  } finally {
    await db.$disconnect();
  }
}

void seed().catch(() => { process.exitCode = 1; });
