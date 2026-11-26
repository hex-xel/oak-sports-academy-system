import type { Prisma } from "@prisma/client";
import type { PaymentOutcomeHistory, PaymentOutcomeDeliveryStatus } from "@oak/shared";
import type { AssessmentEmailSender } from "../../lib/email.js";
import { ApiError } from "../../middleware/error-handler.js";
import { enrollmentHistoryQuerySchema } from "../enrollment/enrollment.schemas.js";
import { getAdminPayment } from "../payments/payment.service.js";
import { appendAudit } from "../audit/audit.service.js";

/** Fresh verified, database-only transaction runner. Never holds a transaction across a provider call. */
export type PaymentNotificationDatabase = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;

/**
 * Read a bounded current Student's durable terminal payment outcomes, regardless of email state.
 * @param tx Verified restricted session transaction. @param input Own cursor and bounded limit.
 * @returns Allowlisted own outcomes and cursor; no recipient, provider, operation or private hashes.
 * @throws Safe validation/forbidden/conflict or SQL errors. Read-only; no session renewal itself.
 */
export async function listPaymentOutcomes(tx: Prisma.TransactionClient,
  input: { limit?: number; cursor?: string }): Promise<PaymentOutcomeHistory> {
  const query = enrollmentHistoryQuerySchema.parse(input);
  const actors = await tx.$queryRaw<Array<{ id: string; role: string }>>`
    SELECT id,role FROM public.users WHERE id=public.oak_current_user_id()`;
  const actor = actors[0];
  if (!actor || actor.role !== "STUDENT") throw new ApiError("FORBIDDEN");
  const cursor = query.cursor ? await tx.paymentOutcome.findFirst({ where: { id: query.cursor, userId: actor.id } }) : null;
  if (query.cursor && !cursor) throw new ApiError("ENROLLMENT_CONFLICT");
  const rows = await tx.paymentOutcome.findMany({ where: { userId: actor.id,
    ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}),
  }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: query.limit + 1,
    include: { payment: { select: { purpose: true } } } });
  const page = rows.slice(0, query.limit);
  return { studentId: actor.id, items: page.map(row => ({ id: row.id, paymentId: row.paymentId,
    purpose: row.payment.purpose === "RENEWAL" ? "RENEWAL" : "FIRST",
    status: row.status === "CONFIRMED" ? "Confirmed" : "Rejected", createdAt: row.createdAt.toISOString() })),
    nextCursor: rows.length > query.limit ? page.at(-1)?.id ?? null : null };
}

/**
 * Attempt one post-commit outcome email using a durable short lease and stable provider key.
 * @param database Fresh session runner for each DB step. @param paymentId Committed target payment.
 * @param sender Existing bounded plain-text transactional sender; no provider SDK/dependency added.
 * @param retry Optional explicit delivery UUID. Omission allows only the first automatic attempt.
 * @returns Actual stored receipt (Sent means provider acceptance), never mailbox-delivery evidence.
 * @throws Safe permission/session/database errors; provider failure becomes Failed without undoing payment.
 * @remarks At most 3 attempts, 30s crash lease and 23h retry window from first attempt. No automatic
 * retry or fresh key after an ambiguous send. Email has immutable payment/grant content, no raw reference.
 */
export async function sendPaymentOutcome(database: PaymentNotificationDatabase, paymentId: string,
  sender: AssessmentEmailSender, retry?: string): Promise<PaymentOutcomeDeliveryStatus> {
  const context = await database(async tx => {
    const before = await getAdminPayment(tx, paymentId);
    if (!before.delivery || (retry && retry !== before.delivery.id)) throw new ApiError("FORBIDDEN");
    const rows = await tx.$queryRaw<Array<{ id: string; leaseId: string; idempotencyKey: string }>>`
      SELECT * FROM public.oak_payment_delivery_claim(${paymentId}::uuid,${retry ?? null}::uuid,${Boolean(retry)}::boolean)`;
    const claim = rows[0];
    if (claim && retry) {
      const actors = await tx.$queryRaw<Array<{ id: string }>>`SELECT public.oak_current_user_id() AS id`;
      if (!actors[0]) throw new ApiError("FORBIDDEN");
      await appendAudit(tx, { userId: actors[0].id, action: "PAYMENT_NOTIFICATION_RETRIED", targetEntity: "Enrollment",
        targetId: paymentId, payload: { deliveryId: claim.id } });
    }
    return { detail: before, claim };
  });
  if (!context.claim) {
    const current = await database(tx => getAdminPayment(tx, paymentId));
    if (!current.delivery) throw new ApiError("FORBIDDEN");
    return current.delivery;
  }
  const { detail, claim } = context;
  const amount = new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(detail.payment.amountSentCentavos / 100);
  const format = (value: string) => new Intl.DateTimeFormat("en-PH", { timeZone: "Asia/Manila", dateStyle: "full", timeStyle: "short" }).format(new Date(value));
  const confirmed = detail.payment.status === "Confirmed";
  const text = `Oak Sports Academy\n\nYour payment of ${amount} is ${confirmed ? "confirmed" : "rejected"}.\n\n` +
    (confirmed && detail.grant ? `Your first Group training package has 10 granted sessions (8 paid + 2 bonus), initially 0 used.\n` +
      `Valid from ${format(detail.grant.startsAt)} until ${format(detail.grant.endsAt)} (Asia/Manila; end exclusive).\n` +
      "A coach and training session will be assigned separately.\n"
      : "No training package was activated. Your approved account remains available. The reference stays reserved; use a different reference for a new claim.\n") +
    (detail.payment.reason ? `\nExplanation: ${detail.payment.reason}\n` : "") +
    "\nOpen Training to review your recorded payment history. Contact the academy if you have questions.";
  let providerId: string | null = null;
  try {
    const sent = await sender({ to: detail.student.email, subject: `Oak Sports Academy payment ${confirmed ? "confirmed" : "status update"}`,
      text, idempotencyKey: claim.idempotencyKey });
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sent.providerId)) providerId = sent.providerId.toLowerCase();
  } catch { /* Only safe failure metadata is stored; no raw provider diagnostics. */ }
  return database(async tx => {
    await tx.$queryRaw`SELECT public.oak_payment_delivery_result(${paymentId}::uuid,${claim.id}::uuid,${claim.leaseId}::uuid,${providerId}::text)`;
    const result = await getAdminPayment(tx, paymentId);
    if (!result.delivery) throw new ApiError("FORBIDDEN");
    return result.delivery;
  });
}
