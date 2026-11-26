import { Prisma, type EnrollmentCheckout as CheckoutRow, type EnrollmentPayment, type TrainingOffer } from "@prisma/client";
import type { CreateEnrollmentCheckoutRequest, EnrollmentCheckout, EnrollmentOffer, EnrollmentPaymentReceipt,
  EnrollmentTerms, PaymentDestinationSnapshot, SubmitEnrollmentPaymentRequest } from "@oak/shared";
import { ApiError, SessionContextError } from "../../middleware/error-handler.js";
import { enrollmentCheckoutSchema, enrollmentHistoryQuerySchema, enrollmentPaymentSchema } from "./enrollment.schemas.js";

type MutationResult = { outcome: string; recordId: string | null };

async function student(tx: Prisma.TransactionClient): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ id: string; role: string }>>`
    SELECT id,role FROM public.users WHERE id=public.oak_current_user_id()`;
  if (!rows[0]) throw new SessionContextError();
  if (rows[0].role !== "STUDENT") throw new ApiError("FORBIDDEN");
  return rows[0].id;
}

function mutationError(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010") {
    const code = error.meta?.["code"];
    if (code === "28000") throw new SessionContextError();
    if (code === "42501") throw new ApiError("FORBIDDEN");
    if (code === "P0001") throw new ApiError("ENROLLMENT_CONFLICT");
  }
  throw error;
}

function recordId(rows: MutationResult[]): string {
  const row = rows[0];
  if (rows.length !== 1) throw new ApiError("INTERNAL_ERROR");
  if (row?.outcome === "DEADLINE") throw new ApiError("ENROLLMENT_DEADLINE_PASSED");
  if (row?.outcome === "AMOUNT") throw new ApiError("PAYMENT_AMOUNT_MISMATCH");
  if (row?.outcome === "REFERENCE") throw new ApiError("PAYMENT_REFERENCE_UNAVAILABLE");
  if (row?.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
  if (row?.outcome !== "OK" || !row.recordId) throw new ApiError("ENROLLMENT_CONFLICT");
  return row.recordId;
}

function terms(row: TrainingOffer | CheckoutRow): EnrollmentTerms {
  const code = "offerCode" in row ? row.offerCode : row.code;
  const elite = code === "EXPERIENCED_ELITE_UNIFORM" || code === "EXPERIENCED_ELITE_NO_UNIFORM";
  const minutes = elite ? 60 : 90;
  const uniform = code !== "EXPERIENCED_GROUP_NO_UNIFORM" && code !== "EXPERIENCED_ELITE_NO_UNIFORM";
  if (!["MODULE_1_GROUP", "EXPERIENCED_GROUP_UNIFORM", "EXPERIENCED_GROUP_NO_UNIFORM", "EXPERIENCED_ELITE_UNIFORM", "EXPERIENCED_ELITE_NO_UNIFORM"].includes(code) ||
    row.paidSessions !== 8 || row.bonusSessions !== 2 || row.classMinutes !== minutes || row.includesUniform !== uniform ||
    row.studentType !== (code === "MODULE_1_GROUP" ? "NEW_WHITE_BELT" : "EXPERIENCED")) throw new ApiError("INTERNAL_ERROR");
  return { offerCode: code as EnrollmentTerms["offerCode"],
    studentType: row.studentType === "NEW_WHITE_BELT" ? "newly-white-belt" : "experienced",
    amountDueCentavos: row.amountDueCentavos, currency: "PHP", includesUniform: row.includesUniform,
    paidSessions: 8, bonusSessions: 2, classMinutes: minutes };
}

/**
 * Project a stored immutable checkout without internal operation/hash or credential fields.
 * @param row Trusted database snapshot protected by enrollment constraints.
 * @returns Public frozen terms, choices and destination metadata; no I/O or persistence.
 * @throws Safe INTERNAL_ERROR when stored offer/session terms are unsupported.
 */
export function checkoutReceipt(row: CheckoutRow): EnrollmentCheckout {
  return { ...terms(row), id: row.id, frequency: row.frequency as 2 | 3,
    availability: row.availability as "weekday" | "weekend", program: row.program as EnrollmentCheckout["program"],
    destination: row.destinationSnapshot as unknown as PaymentDestinationSnapshot, createdAt: row.createdAt.toISOString() };
}

/**
 * Project a stored payment without internal operation/hash/actor fields.
 * @param row Trusted payment row protected by terminal-state and amount constraints.
 * @returns Public receipt with its actual status and decision timestamp; pure, no side effects.
 * @throws No business errors; database constraints supply valid enum/date values.
 */
export function paymentReceipt(row: EnrollmentPayment & { receipt?: { id: string } | null }): EnrollmentPaymentReceipt {
  return { id: row.id, checkoutId: row.checkoutId,
    status: row.status === "PENDING" ? "Pending" : row.status === "CONFIRMED" ? "Confirmed" : "Rejected",
    version: row.version, method: row.method === "GCASH" ? "gcash" : "qr_ph",
    amountSentCentavos: row.amountSentCentavos, reference: row.reference, createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null, reason: row.reason, ...(row.receipt ? { receiptId: row.receipt.id } : {}) };
}

/**
 * Project a stored first-Group offer without internal or private fields.
 * @param row Trusted offer constrained to the approved catalog and training terms.
 * @returns Current public terms, version and availability; pure, no side effects.
 * @throws Safe INTERNAL_ERROR for unsupported stored offer/session terms.
 */
export function offerReceipt(row: TrainingOffer): EnrollmentOffer {
  return { ...terms(row), id: row.id, version: row.version, enabled: row.enabled };
}

/**
 * Load eligible first Group offers, initializing missing approved defaults without overwriting edits.
 * @param tx Transaction with verified opaque-session identity on the restricted runtime client.
 * @returns Curated offers for this approved Student type; no participant or private digest fields.
 * @throws Safe forbidden/eligibility/session errors; actual database failures propagate.
 * @remarks Catalog initialization commits only with the caller transaction. No entitlement created.
 */
export async function listOffers(tx: Prisma.TransactionClient): Promise<EnrollmentOffer[]> {
  await student(tx);
  try {
    const rows = await tx.$queryRaw<TrainingOffer[]>`SELECT * FROM public.oak_enrollment_offers()`;
    return rows.map(offerReceipt);
  } catch (error) { return mutationError(error); }
}

/**
 * Freeze an eligible own checkout and append audit exactly once inside the caller transaction.
 * @param tx Verified restricted session transaction; never an outer Prisma client.
 * @param input Strict Student choices and stable operation UUID; no authority over price or ownership.
 * @param destination Trusted server-read public QR configuration, never request input.
 * @returns Original immutable receipt on identical replay, including after fee revisions.
 * @throws Safe validation/conflict/session errors; SQL/audit failures roll back together.
 */
export async function createCheckout(tx: Prisma.TransactionClient, input: CreateEnrollmentCheckoutRequest,
  destination: PaymentDestinationSnapshot): Promise<EnrollmentCheckout> {
  const request = enrollmentCheckoutSchema.parse(input);
  const userId = await student(tx);
  try {
    await enableDevelopmentEnrollmentCutoff(tx);
    const rows = await tx.$queryRaw<MutationResult[]>`SELECT * FROM public.oak_enrollment_checkout(
      ${request.operationId}::uuid,${request.offerId}::uuid,${request.offerVersion}::integer,${request.frequency}::integer,
      ${request.availability}::text,${request.program ?? null}::text,${JSON.stringify(destination)}::jsonb)`;
    const id = recordId(rows);
    const row = await tx.enrollmentCheckout.findFirst({ where: { id, userId } });
    if (!row) throw new ApiError("ENROLLMENT_CONFLICT");
    return checkoutReceipt(row);
  } catch (error) { return mutationError(error); }
}

function developmentEnrollmentCutoffEnabled(): boolean {
  return process.env.NODE_ENV === "development" && process.env.ENROLLMENT_CUTOFF_ENABLED === "true";
}

/**
 * Project the expired first-enrollment deadline for this verified Student.
 * @param tx Restricted transaction with the Student's own-read policies.
 * @param userId Verified session identity.
 * @returns The Manila-displayable deadline as ISO, or undefined when Training stays available.
 */
export async function readExpiredEnrollmentDeadline(tx: Prisma.TransactionClient, userId: string): Promise<string | undefined> {
  if (!developmentEnrollmentCutoffEnabled()) return undefined;
  const now = new Date();
  const application = await tx.registrationApplication.findFirst({
    where: {
      currentUserId: userId, stage: "SUBMITTED", status: "APPROVED",
      approvedAt: { lt: new Date(now.getTime() - 168 * 60 * 60 * 1000) },
      enrollment: { is: null },
      enrollmentCheckouts: { none: { purpose: "FIRST", payments: { some: {
        status: { in: ["PENDING", "CONFIRMED"] },
      } } } },
    },
    select: { approvedAt: true },
  });
  return application?.approvedAt
    ? new Date(application.approvedAt.getTime() + 168 * 60 * 60 * 1000).toISOString()
    : undefined;
}

async function enableDevelopmentEnrollmentCutoff(tx: Prisma.TransactionClient): Promise<void> {
  if (developmentEnrollmentCutoffEnabled()) {
    await tx.$queryRaw`SELECT set_config('oak.enrollment_cutoff', 'on', true)`;
  }
}

/**
 * Atomically reserve a reference and record an exact-amount own Pending claim plus audit.
 * @param tx Verified restricted session transaction; caller owns commit/rollback.
 * @param input Strict claim with stable operation UUID; references never enter logs or audit metadata.
 * @param destination Current trusted destination; must match frozen QR/payee metadata.
 * @returns Curated original payment receipt on replay. No registration/enrollment/grant is changed.
 * @throws Safe ownership/amount/reference/conflict/destination errors; failures never activate training.
 */
export async function submitPayment(tx: Prisma.TransactionClient, input: SubmitEnrollmentPaymentRequest,
  destination: PaymentDestinationSnapshot | null): Promise<EnrollmentPaymentReceipt> {
  const request = enrollmentPaymentSchema.parse(input);
  const userId = await student(tx);
  const checkout = await tx.enrollmentCheckout.findFirst({ where: { id: request.checkoutId, userId, purpose: "FIRST" } });
  if (!checkout) throw new ApiError("ENROLLMENT_CONFLICT");
  // Existing receipts remain recoverable after a destination rotation; only a new
  // claim needs the displayed, currently bundled QR to match the frozen snapshot.
  const existing = await tx.enrollmentPayment.findFirst({ where: { operationId: request.operationId, userId, purpose: "FIRST" } });
  if (!existing) {
    if (request.method !== "qr_ph") throw new ApiError("VALIDATION_ERROR");
    const frozen = checkout.destinationSnapshot as unknown as PaymentDestinationSnapshot;
    if (!destination || frozen.mode !== destination.mode || frozen.gcash.assetVersion !== destination.gcash.assetVersion ||
      frozen.qrPh.assetVersion !== destination.qrPh.assetVersion || frozen.gcash.payeeName !== destination.gcash.payeeName ||
      frozen.qrPh.payeeName !== destination.qrPh.payeeName) throw new ApiError("PAYMENT_DESTINATION_UNAVAILABLE");
  }
  try {
    await enableDevelopmentEnrollmentCutoff(tx);
    const rows = await tx.$queryRaw<MutationResult[]>`SELECT * FROM public.oak_enrollment_submit_with_receipt(
      ${request.operationId}::uuid,${request.checkoutId}::uuid,${request.method}::text,${request.amountSentCentavos}::integer,${request.reference}::text,${request.receiptId ?? null}::uuid)`;
    const id = recordId(rows);
    const row = await tx.enrollmentPayment.findFirst({ where: { id, userId, purpose: "FIRST" }, include: { receipt: { select: { id: true } } } });
    if (!row) throw new ApiError("ENROLLMENT_CONFLICT");
    return paymentReceipt(row);
  } catch (error) { return mutationError(error); }
}

/**
 * Read own payment history using stable descending creation-time/UUID keyset pagination.
 * @param tx Verified restricted session transaction; inactive sessions cannot read history.
 * @param input Bounded limit and optional own payment cursor; no target user or free search.
 * @returns Allowlisted receipts and the next own cursor, without internal operation/digest fields.
 * @throws Validation/forbidden/conflict for malformed or foreign cursors; SQL errors propagate.
 * @remarks Read-only/background; history remains available after enrollment or rejection.
 */
export async function listPayments(tx: Prisma.TransactionClient,
  input: { limit: number; cursor?: string }): Promise<{ items: EnrollmentPaymentReceipt[]; nextCursor: string | null }> {
  const query = enrollmentHistoryQuerySchema.parse(input);
  const userId = await student(tx);
  const cursor = query.cursor ? await tx.enrollmentPayment.findFirst({ where: { id: query.cursor, userId, purpose: "FIRST" } }) : null;
  if (query.cursor && !cursor) throw new ApiError("ENROLLMENT_CONFLICT");
  const rows = await tx.enrollmentPayment.findMany({ where: { userId, purpose: "FIRST",
    ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}),
  }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: query.limit + 1, include: { receipt: { select: { id: true } } } });
  const page = rows.slice(0, query.limit);
  return { items: page.map(paymentReceipt), nextCursor: rows.length > query.limit ? page.at(-1)?.id ?? null : null };
}
