import { getRenewalDecisionPreview } from "../enrollment/renewal.service.js";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { AdminPaymentDetail, AdminPaymentQueue, DecideEnrollmentPaymentRequest } from "@oak/shared";
import { ApiError, SessionContextError } from "../../middleware/error-handler.js";
import { checkoutReceipt, paymentReceipt } from "../enrollment/enrollment.service.js";
import { enrollmentDecisionSchema, enrollmentHistoryQuerySchema } from "../enrollment/enrollment.schemas.js";

/** Name-only search avoids putting private payment references into query URLs/logs. */
export const adminPaymentQuerySchema = enrollmentHistoryQuerySchema.extend({
  status: z.enum(["Pending", "Confirmed", "Rejected"]).optional(),
  search: z.string().trim().min(1).max(80).optional(),
});

async function admin(tx: Prisma.TransactionClient): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ role: string }>>`SELECT role FROM public.users WHERE id=public.oak_current_user_id()`;
  if (!rows[0]) throw new SessionContextError();
  if (rows[0].role !== "ADMIN") throw new ApiError("FORBIDDEN");
}

/**
 * Read a first-payment reconciliation and its original grant for an authorized Admin.
 * @param tx Verified restricted session transaction; users self-only RLS is unchanged.
 * @param id Actual target payment UUID; unavailable targets have the same safe forbidden result.
 * @returns Allowlisted reconciliation data, including a grant only when one exists.
 * @throws Safe session/forbidden errors or database failure. Read-only; no session renewal itself.
 */
export async function getAdminPayment(tx: Prisma.TransactionClient, id: string): Promise<AdminPaymentDetail> {
  await admin(tx);
  z.string().uuid().parse(id);
  const row = await tx.enrollmentPayment.findFirst({ where: { id, purpose: "FIRST" }, include: {
    receipt: { select: { id: true } },
    checkout: { include: { application: { select: { profile: { select: { firstName: true, surname: true } } } } } },
    enrollment: { include: { entitlements: { where: { kind: "FIRST", cycleNumber: 0 }, take: 1 } } },
  } });
  if (!row) throw new ApiError("FORBIDDEN");
  // Reuse the reviewed submitted-application projection; no broad users read grant.
  const accounts = await tx.$queryRaw<Array<{ id: string; email: string; displayName: string }>>`
    SELECT id,email,"displayName" FROM public.oak_registration_account(${row.checkout.applicationId}::uuid)`;
  const account = accounts[0];
  if (!account || account.id !== row.userId) throw new ApiError("FORBIDDEN");
  const profile = row.checkout.application.profile;
  // This historical payment must keep its first grant even after later cycles;
  // the current-package projection is a separate T008 reader.
  const grant = row.enrollment?.entitlements[0];
  const deliveries = await tx.$queryRaw<Array<{ id: string; state: string; attemptCount: number; reasonCode: string | null; acceptedAt: Date | null }>>`
    SELECT * FROM public.oak_payment_delivery_status(${id}::uuid)`;
  const delivery = deliveries[0];
  return { student: { id: account.id, email: account.email,
    name: profile ? [profile.firstName, profile.surname].join(" ") : account.displayName },
    payment: paymentReceipt(row), checkout: checkoutReceipt(row.checkout),
    grant: grant ? { id: grant.id, enrollmentId: grant.enrollmentId, startsAt: grant.startsAt.toISOString(),
      endsAt: grant.endsAt.toISOString(), timezone: "Asia/Manila", totalSessions: 10, usedSessions: 0, remainingSessions: 10 } : null,
    delivery: delivery ? { id: delivery.id, state: delivery.state === "SENT" ? "Sent" : delivery.state === "FAILED" ? "Failed" : "Pending",
      attemptCount: delivery.attemptCount, reasonCode: delivery.reasonCode, acceptedAt: delivery.acceptedAt?.toISOString() ?? null } : null };
}

/**
 * List a bounded stable Admin payment page with optional status and Student-name search.
 * @param tx Current Admin restricted transaction; never a privileged migration client.
 * @param input Strict limit/cursor/status/search; arbitrary identity/reference queries are refused.
 * @returns At most 50 reviewed reconciliation projections and an opaque payment cursor.
 * @throws Validation/session/forbidden/conflict; no writes, email or background renewal.
 */
export async function listAdminPayments(tx: Prisma.TransactionClient,
  input: z.input<typeof adminPaymentQuerySchema>): Promise<AdminPaymentQueue> {
  await admin(tx);
  const query = adminPaymentQuerySchema.parse(input);
  const cursor = query.cursor ? await tx.enrollmentPayment.findFirst({ where: { id: query.cursor } }) : null;
  if (query.cursor && !cursor) throw new ApiError("ENROLLMENT_CONFLICT");
  const status: Prisma.EnrollmentPaymentWhereInput["status"] = query.status
    ? query.status === "Pending" ? "PENDING" : query.status === "Confirmed" ? "CONFIRMED" : "REJECTED" : undefined;
  const rows = await tx.enrollmentPayment.findMany({ where: {
    ...(status ? { status } : {}),
    ...(query.search ? { checkout: { application: { profile: { AND: query.search.split(/\s+/).map(term => ({ OR: [
      { firstName: { contains: term, mode: "insensitive" as const } }, { surname: { contains: term, mode: "insensitive" as const } },
    ] })) } } } } : {}),
    ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}),
  }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: query.limit + 1, include: {
    receipt: { select: { id: true } },
    checkout: { select: { applicationId: true, application: {
      select: { profile: { select: { firstName: true, surname: true } } },
    } } },
  } });
  const page = rows.slice(0, query.limit);
  if (!page.length) return { items: [], nextCursor: null };
  // Keep the existing account authorization while avoiding a network round trip per claim.
  const applicationIds = [...new Set(page.map(row => row.checkout.applicationId))];
  const accounts = await tx.$queryRaw<Array<{ applicationId: string; id: string; email: string; displayName: string }>>`
    SELECT source.id AS "applicationId", account.id, account.email, account."displayName"
    FROM unnest(ARRAY[${Prisma.join(applicationIds)}]::uuid[]) AS source(id)
    CROSS JOIN LATERAL public.oak_registration_account(source.id) AS account`;
  const accountsByApplication = new Map(accounts.map(account => [account.applicationId, account]));
  const items = page.map((row): AdminPaymentQueue["items"][number] => {
    const account = accountsByApplication.get(row.checkout.applicationId);
    if (!account || account.id !== row.userId) throw new ApiError("FORBIDDEN");
    const profile = row.checkout.application.profile;
    return {
      kind: row.purpose === "RENEWAL" ? "RENEWAL" : "FIRST",
      student: { id: account.id, email: account.email,
        name: profile ? [profile.firstName, profile.surname].join(" ") : account.displayName },
      payment: paymentReceipt(row),
    };
  });
  return { items, nextCursor: rows.length > query.limit ? page.at(-1)?.id ?? null : null };
}

/**
 * Decide a Pending payment atomically with activation/outcome/audit in the same transaction.
 * @param tx Current verified Admin transaction, committed by the caller only on success.
 * @param id Actual payment UUID; ownership/role and eligibility are independently checked in SQL.
 * @param input Explicit confirmation/version/stable operation; no client grant/date authority.
 * @returns Authoritative terminal reconciliation receipt; identical authorized replay is read-only.
 * @throws Safe validation/conflict/forbidden/session errors; any SQL/audit failure rolls back all writes.
 * @remarks No provider call or automatic retry. Optional email is a later post-commit task.
 */
export async function decidePayment(tx: Prisma.TransactionClient, id: string,
  input: DecideEnrollmentPaymentRequest): Promise<AdminPaymentDetail> {
  await admin(tx);
  z.string().uuid().parse(id);
  const request = enrollmentDecisionSchema.parse(input);
  try {
    const rows = await tx.$queryRaw<Array<{ outcome: string; recordId: string | null }>>`
      SELECT * FROM public.oak_payment_decide(${id}::uuid,${request.operationId}::uuid,${request.expectedVersion}::integer,
        ${request.decision}::text,${request.confirmed}::boolean,${request.reason ?? null}::text)`;
    const result = rows[0];
    if (rows.length !== 1 || !result) throw new ApiError("INTERNAL_ERROR");
    if (result.outcome === "FORBIDDEN") throw new ApiError("FORBIDDEN");
    if (result.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
    if (result.outcome !== "OK" || result.recordId !== id) throw new ApiError("ENROLLMENT_CONFLICT");
    return await getAdminPayment(tx, id);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010") {
      if (error.meta?.["code"] === "28000") throw new SessionContextError();
      if (error.meta?.["code"] === "42501") throw new ApiError("FORBIDDEN");
      if (error.meta?.["code"] === "23505") throw new ApiError("ENROLLMENT_CONFLICT");
    }
    throw error;
  }
}

/** Read a renewal queue row using existing Admin payment and account read grants. */
async function readRenewalQueueRow(tx: Prisma.TransactionClient, id: string) {
  const row = await tx.enrollmentPayment.findFirst({ where: { id, purpose: "RENEWAL" }, include: {
    receipt: { select: { id: true } },
    checkout: { include: { application: { select: { profile: { select: { firstName: true, surname: true } } } } } },
  } });
  if (!row) throw new ApiError("FORBIDDEN");
  const accounts = await tx.$queryRaw<Array<{ id: string; email: string; displayName: string }>>`
    SELECT id,email,"displayName" FROM public.oak_registration_account(${row.checkout.applicationId}::uuid)`;
  const account = accounts[0];
  if (!account || account.id !== row.userId) throw new ApiError("FORBIDDEN");
  const profile = row.checkout.application.profile;
  return { student: { id: account.id, email: account.email,
    name: profile ? [profile.firstName, profile.surname].join(" ") : account.displayName }, payment: paymentReceipt(row) };
}

/** Read the correct Admin reconciliation projection and current renewal preview when applicable. */
export async function getAdminPaymentReview(tx: Prisma.TransactionClient, id: string) {
  await admin(tx);
  const row = await tx.enrollmentPayment.findFirst({ where: { id }, select: { purpose: true } });
  if (!row) throw new ApiError("FORBIDDEN");
  if (row.purpose === "FIRST") return { ...await getAdminPayment(tx, id), kind: "FIRST" as const };
  const [{ student }, renewal] = await Promise.all([readRenewalQueueRow(tx, id), getRenewalDecisionPreview(tx, id)]);
  return { kind: "RENEWAL" as const, student, renewal, payment: renewal.payment, checkout: null, grant: null, delivery: null };
}
