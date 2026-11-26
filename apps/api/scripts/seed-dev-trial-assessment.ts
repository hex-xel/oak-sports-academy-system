import { randomBytes, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/modules/auth/password.service.js";

async function seed(): Promise<void> {
  const datasourceUrl = process.env.DEV_RETENTION_SEED_DATABASE_URL;
  if (process.env.NODE_ENV !== "development" || process.argv[2] !== "--seed-isolated-development" || !datasourceUrl) {
    throw new Error("An explicit isolated development seed target is required.");
  }

  const db = new PrismaClient({ datasourceUrl });
  try {
    const admin = await db.user.findFirst({
      where: { role: "ADMIN", status: "ACTIVE" }, select: { id: true }, orderBy: { createdAt: "asc" },
    });
    if (!admin) throw new Error("An active development Admin is required.");

    const suffix = randomBytes(4).toString("hex");
    const password = `Trial-${randomBytes(12).toString("hex")}A1!`;
    const passwordHash = await hashPassword(password);
    const now = Date.now();
    const submittedAt = new Date(now - 86_400_000);
    const startsAt = new Date(now - 7_200_000);
    const endsAt = new Date(now - 3_600_000);
    const fixtures = [
      { name: "Trial Demo White Belt", type: "NEW_WHITE_BELT", email: `trial-white-${suffix}@example.test` },
      { name: "Trial Demo Experienced", type: "EXPERIENCED", email: `trial-experienced-${suffix}@example.test` },
    ] as const;

    await db.$transaction(async tx => {
      for (const fixture of fixtures) {
        const user = await tx.user.create({ data: {
          email: fixture.email, passwordHash, role: "STUDENT", status: "PENDING_APPROVAL",
          emailVerifiedAt: submittedAt,
        } });
        const application = await tx.registrationApplication.create({ data: {
          userId: user.id, studentType: fixture.type, stage: "SUBMITTED", status: "FREE_TRIAL_SCHEDULED",
          startOperationId: randomUUID(), submitOperationId: randomUUID(),
          submissionHash: randomBytes(32).toString("hex"), submittedAt,
        } });
        const dateOfBirth = new Date("2000-01-01T00:00:00.000Z");
        await tx.studentProfile.create({ data: {
          applicationId: application.id, firstName: "Trial Demo",
          surname: fixture.name.replace("Trial Demo ", ""), gender: "female", dateOfBirth,
          ageAtSubmission: submittedAt.getUTCFullYear() - dateOfBirth.getUTCFullYear(),
          mobile: "9000000000", houseAndLot: "Development fixture", barangay: "Fixture",
          municipality: "Fixture", province: "Fixture", validIdType: "school-id",
        } });
        await tx.trialAssessment.create({ data: {
          applicationId: application.id, startsAt, endsAt, capacity: 10,
          operationId: randomUUID(), scheduledBy: admin.id,
        } });
      }
    });
    for (const fixture of fixtures) console.log(`${fixture.name} — ${fixture.email}`);
    console.log(`Synthetic login password: ${password}`);
  } finally {
    await db.$disconnect();
  }
}

void seed().catch(() => {
  console.error("Could not seed trial applicants. Check the isolated development connection and migrations.");
  process.exitCode = 1;
});
