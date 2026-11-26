import { Prisma, type TrainingOffer } from "@prisma/client";
import type { AdminTrainingOffer, UpdateEnrollmentOfferRequest } from "@oak/shared";
import { z } from "zod";
import { ApiError } from "../../middleware/error-handler.js";
import { enrollmentOfferUpdateSchema } from "./enrollment.schemas.js";
import { offerReceipt } from "./enrollment.service.js";

function adminOfferReceipt(row: TrainingOffer): AdminTrainingOffer {
  const { code } = row;
  switch (code) {
    case "MODULE_1_GROUP":
    case "EXPERIENCED_GROUP_UNIFORM":
    case "EXPERIENCED_GROUP_NO_UNIFORM":
    case "EXPERIENCED_ELITE_UNIFORM":
    case "EXPERIENCED_ELITE_NO_UNIFORM":
      return offerReceipt(row);
    case "MODULE_1_GROUP_RENEWAL":
    case "MODULE_2_GROUP_RENEWAL":
    case "EXPERIENCED_GROUP_RENEWAL":
    case "EXPERIENCED_ELITE_RENEWAL":
      if (row.purpose !== "RENEWAL" || row.includesUniform || row.paidSessions !== 8 ||
        row.bonusSessions !== 2 || row.classMinutes !== (code === "EXPERIENCED_ELITE_RENEWAL" ? 60 : 90) ||
        (code === "EXPERIENCED_ELITE_RENEWAL" && row.studentType !== "EXPERIENCED")) throw new ApiError("INTERNAL_ERROR");
      return { id: row.id, offerCode: code, version: row.version, enabled: row.enabled,
        studentType: row.studentType === "NEW_WHITE_BELT" ? "newly-white-belt" : "experienced",
        amountDueCentavos: row.amountDueCentavos, currency: "PHP", includesUniform: false,
        paidSessions: 8, bonusSessions: 2, classMinutes: code === "EXPERIENCED_ELITE_RENEWAL" ? 60 : 90 };
    default:
      throw new ApiError("FORBIDDEN");
  }
}

async function admin(tx: Prisma.TransactionClient): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ role: string }>>`SELECT u.role FROM public.users u WHERE u.id=public.oak_current_user_id()`;
  if (rows[0]?.role !== "ADMIN") throw new ApiError("FORBIDDEN");
}

/**
 * Read approved Group/Elite offers, initializing only existing Group defaults without replacing edited fees.
 * @param tx Verified restricted Admin transaction. @returns Curated bounded offers.
 * @throws Safe forbidden/session/database failures; initialization commits with the caller only.
 */
export async function listAdminOffers(tx: Prisma.TransactionClient): Promise<AdminTrainingOffer[]> {
  await admin(tx);
  return (await tx.$queryRaw<TrainingOffer[]>`SELECT * FROM public.oak_training_offers()`).map(adminOfferReceipt);
}

/**
 * Read an actual offer for the verified Admin without changing it.
 * @param tx Restricted transaction carrying verified session context.
 * @param id Actual offer UUID; identifiers alone never confer authority.
 * @returns Curated current training terms; no writes or external effects.
 * @throws Validation, safe forbidden or database errors for malformed/unavailable targets.
 */
export async function getAdminOffer(tx: Prisma.TransactionClient, id: string): Promise<AdminTrainingOffer> {
  await admin(tx); z.string().uuid().parse(id);
  const row = await tx.trainingOffer.findUnique({ where: { id } });
  if (!row) throw new ApiError("FORBIDDEN");
  return adminOfferReceipt(row);
}

/**
 * Save a confirmed fee-only revision and audit atomically, preserving every old snapshot.
 * @param tx Verified restricted Admin transaction. @param id Existing offer UUID.
 * @param input Strict positive integer fee/version/confirmation only.
 * @returns Current curated offer after commit by caller. No automatic retry on conflict/timeout.
 * @throws Safe validation/forbidden/conflict; any audit/database failure rolls back the fee.
 */
export async function updateOfferFee(tx: Prisma.TransactionClient, id: string, input: UpdateEnrollmentOfferRequest): Promise<AdminTrainingOffer> {
  await admin(tx); z.string().uuid().parse(id);
  const value = enrollmentOfferUpdateSchema.parse(input);
  try {
    const rows = await tx.$queryRaw<Array<{ outcome: string; recordId: string | null }>>`
      SELECT * FROM public.oak_training_fee(${id}::uuid,${value.expectedVersion}::integer,${value.amountDueCentavos}::integer,${value.confirmed}::boolean)`;
    const result = rows[0];
    if (result?.outcome === "FORBIDDEN") throw new ApiError("FORBIDDEN");
    if (result?.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
    if (result?.outcome !== "OK" || result.recordId !== id) throw new ApiError("ENROLLMENT_CONFLICT");
    return await getAdminOffer(tx, id);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010" && error.meta?.["code"] === "42501") throw new ApiError("FORBIDDEN");
    throw error;
  }
}

type AdminTrainingQueues = {
  dueRenewals: number;
  pendingBeltApplications: number;
  items: Array<{
    studentId: string; studentName: string; endsAt: string;
    expired: boolean; exhausted: boolean; hasPendingPayment: boolean;
  }>;
};

/**
 * Read Admin Training queue totals and an optional bounded renewal page.
 * @param tx Verified Admin transaction.
 * @param cursor Optional Student ID after which to page.
 * @param take Zero for totals only, otherwise the number of renewal rows to read.
 * @returns Counts and allowlisted renewal summaries.
 */
export async function readAdminTrainingQueues(tx: Prisma.TransactionClient, cursor: string | null, take: number): Promise<AdminTrainingQueues> {
  const [row] = await tx.$queryRaw<Array<{ value: AdminTrainingQueues }>>`
    SELECT public.oak_admin_training_queues(${cursor}::uuid, ${take}::integer) AS value`;
  if (!row) throw new ApiError("INTERNAL_ERROR");
  return row.value;
}
