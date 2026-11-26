import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { expect } from "vitest";
import type { createSecurityDatabase } from "../helpers/db.js";
import { enrollmentFixture } from "./helpers.js";

type Source = { userId: string; enrollmentId: string; grantId: string; checkoutId: string; paymentId: string; reference: string };
type Quote = { id: string; userId: string; offerId: string; amount: number };

/**
 * Construct shared structural renewal fixture helpers without running any tests or opening a connection.
 * @param fixture Already guarded local disposable fixture; callers use only its explicitly owned source identities.
 * @returns First paid setup, quote/claim/activation constructors and an always-rollback transaction helper.
 * @throws On ownership, SQL constraint or assertion failure. Constructors are privileged test setup only;
 * IDs are explicitly registered; use rollback or the guarded fixture cleanup after a commit.
 * No HTTP, provider upload or runtime activation is tested here.
 */
export function renewalFoundationFixture(fixture: ReturnType<typeof createSecurityDatabase>) {
  // Existing owned first-cycle records may commit. All new quote/renewal/activation
  // rows below register generated IDs before writes; rollback tests leave no data,
  // while T007 explicitly committed cleanup tests use the same scoped registries.
  // Elite sources use the same explicit ownership registry as Group sources.
  async function source(experienced = false, confirmedAt = new Date(), elite = false, userId: string = fixture.alice.id): Promise<Source> {
    if(userId!==fixture.alice.id && userId!==fixture.bob.id) throw new Error("Unknown owned paid-source principal.");
    const seed = await enrollmentFixture(fixture, userId, experienced, elite);
    const reference = `FIRST-${randomUUID()}`;
    const payment = await fixture.admin.enrollmentPayment.create({ data: { userId, checkoutId: seed.checkout.id,
      amountSentCentavos: seed.offer.amountDueCentavos, method: "GCASH", reference, canonicalReference: reference.toUpperCase(),
      operationId: randomUUID(), payloadHash: "a".repeat(64) } });
    const saved = confirmedAt;
    await fixture.admin.enrollmentPayment.update({ where: { id: payment.id }, data: { status: "CONFIRMED", version: 2,
      decisionOperationId: randomUUID(), decisionHash: "b".repeat(64), decidedBy: fixture.actor.id, decidedAt: saved } });
    const enrollment = await fixture.admin.studentEnrollment.create({ data: { userId, applicationId: seed.application.id, paymentId: payment.id } });
    const end = await fixture.admin.$queryRaw<Array<{ value: Date }>>`SELECT public.oak_package_month_end(${saved}::timestamptz) AS value`;
    const grant = await fixture.admin.packageEntitlement.create({ data: { enrollmentId: enrollment.id, userId, startsAt: saved, endsAt: end[0]!.value } });
    return { userId, enrollmentId: enrollment.id, grantId: grant.id, checkoutId: seed.checkout.id, paymentId: payment.id, reference };
  }

  async function rollback(run: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
    const marker = new Error("Intentional renewal foundation rollback.");
    try {
      await fixture.admin.$transaction(async tx => {
        await run(tx);
        await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
        throw marker;
      });
    } catch (error) { if (error !== marker) throw error; }
  }

  async function quote(tx: Prisma.TransactionClient, seed: Source, options: { skipContext?: boolean; module?: number; progressVersion?: number; predecessorId?: string; predecessorCycle?: number; frequency?: 2 | 3; availability?: "weekday" | "weekend"; program?: "kyorugi" | "poomsae" | "mixed"; module2Offer?: boolean } = {}): Promise<Quote> {
    // These exact default IDs are requested for creation here, never discovered
    // from existing database records. The fixture preflight rejected unowned offers.
    for (const suffix of ["1", "2", "3"]) fixture.ownEnrollmentOffer(`00700000-0000-4000-8000-00000000000${suffix}`);
    await tx.$executeRaw`SELECT public.oak_renewal_offer_defaults()`;
    const original = await tx.enrollmentCheckout.findUniqueOrThrow({ where: { id: seed.checkoutId } });
    const code = original.studentType === "EXPERIENCED" ? "EXPERIENCED_GROUP_RENEWAL" : options.module2Offer ? "MODULE_2_GROUP_RENEWAL" : "MODULE_1_GROUP_RENEWAL";
    const rows = await tx.$queryRaw<Array<{ id: string; enabled: boolean; version: number }>>`SELECT id,enabled,version FROM public.training_offers WHERE code=${code}`;
    const offer = rows[0]!;
    let version = offer.version;
    if (!offer.enabled) {
      version++;
      await tx.$executeRaw`UPDATE public.training_offers SET enabled=true,version=${version},"updatedAt"=now() WHERE id=${offer.id}::uuid`;
    }
    const id = randomUUID(); const op = randomUUID(); const hash = "c".repeat(64);
    fixture.ownRenewalRecord("enrollment_checkouts", id); fixture.ownRenewalRecord("renewal_checkout_context", id);
    const rowsInserted = await tx.$executeRaw`INSERT INTO public.enrollment_checkouts
      (id,"userId",purpose,"applicationId","offerId","offerVersion","offerCode","studentType","amountDueCentavos","includesUniform","paidSessions","bonusSessions","classMinutes",frequency,availability,program,"destinationSnapshot","operationId","payloadHash")
      SELECT ${id}::uuid,c."userId",'RENEWAL',c."applicationId",${offer.id}::uuid,${version},${code},c."studentType",399900,false,8,2,90,${options.frequency ?? 3},${options.availability ?? 'weekend'},${options.program ?? original.program},c."destinationSnapshot",${op}::uuid,${hash}
      FROM public.enrollment_checkouts c WHERE c.id=${seed.checkoutId}::uuid`;
    expect(rowsInserted).toBe(1);
    if (!options.skipContext) {
      await tx.$executeRaw`INSERT INTO public.renewal_checkout_context
        ("checkoutId","userId","enrollmentId","predecessorId","predecessorCycle","currentPackageVersion","progressVersion",module,"operationId","requestHash")
        VALUES(${id}::uuid,${seed.userId}::uuid,${seed.enrollmentId}::uuid,${options.predecessorId ?? seed.grantId}::uuid,${options.predecessorCycle ?? 0},${(options.predecessorCycle ?? 0) + 1},${options.progressVersion ?? 1},${original.studentType === "EXPERIENCED" ? null : options.module ?? 1},${op}::uuid,${hash})`;
    }
    return { id, userId: seed.userId, offerId: offer.id, amount: 399900 };
  }

  async function claim(tx: Prisma.TransactionClient, q: Quote, options: { reference?: string; purpose?: string; amount?: number; evidence?: boolean; method?: "GCASH" | "QR_PH" } = {}) {
    const id = randomUUID(); const reference = options.reference ?? `RENEW-${randomUUID()}`;
    fixture.ownRenewalRecord("enrollment_payments", id);
    await tx.$executeRaw`INSERT INTO public.enrollment_payments
      (id,"userId","checkoutId",purpose,"amountSentCentavos",method,reference,"canonicalReference","operationId","payloadHash")
      VALUES(${id}::uuid,${q.userId}::uuid,${q.id}::uuid,${options.purpose ?? "RENEWAL"},${options.amount ?? q.amount},${options.method ?? "GCASH"}::public."EnrollmentPaymentMethod",${reference},${reference.toUpperCase()},${randomUUID()}::uuid,${"d".repeat(64)})`;
    if (options.evidence !== false && (options.purpose ?? "RENEWAL") === "RENEWAL") {
      const receipt = randomUUID(); const saved = new Date();
      await tx.$executeRaw`INSERT INTO public.payment_receipts
        (id,"operationId","userId","checkoutId","amountDueCentavos","paymentId","objectKey","mimeType","byteSize",checksum,width,height,state,"createdAt","readyAt")
        VALUES(${receipt}::uuid,${randomUUID()}::uuid,${q.userId}::uuid,${q.id}::uuid,${q.amount},${id}::uuid,${`${q.userId}/${receipt}.png`},'image/png',5120,${"e".repeat(64)},400,400,'READY',${saved}::timestamptz,${saved}::timestamptz)`;
    }
    return id;
  }

  async function activate(tx: Prisma.TransactionClient, seed: Source, q: Quote, paymentId: string, medicalSessions = 0, activatedAt = new Date()) {
    const context = await tx.renewalCheckoutContext.findUniqueOrThrow({ where: { checkoutId: q.id } });
    const cycle = context.predecessorCycle + 1;
    const id = randomUUID(); const next = randomUUID(); const op = randomUUID(); const batch = randomUUID(); const saved = activatedAt; const hash = "f".repeat(64);
    fixture.ownRenewalRecord("renewal_activations", id); fixture.ownRenewalRecord("package_entitlements", next);
    fixture.ownRenewalRecord("enrollment_current_package", seed.enrollmentId);
    await tx.$executeRaw`UPDATE public.enrollment_payments SET status='CONFIRMED',version=2,"decisionOperationId"=${op}::uuid,"decisionHash"=${hash},"decidedBy"=${fixture.actor.id}::uuid,"decidedAt"=${saved}::timestamptz WHERE id=${paymentId}::uuid`;
    await tx.$executeRaw`INSERT INTO public.package_entitlements(id,"enrollmentId","userId",kind,"cycleNumber","redeemedSessions","totalSessions","startsAt","endsAt")
      VALUES(${next}::uuid,${seed.enrollmentId}::uuid,${seed.userId}::uuid,'RENEWAL',${cycle},${medicalSessions},${10 + medicalSessions},${saved}::timestamptz,public.oak_package_month_end(${saved}::timestamptz))`;
    await tx.$executeRaw`INSERT INTO public.renewal_activations
      (id,"paymentId","checkoutId","userId","enrollmentId","predecessorId","successorId","predecessorCycle","cycleNumber",module,"progressVersion","redeemedSessions","redemptionBatchId","operationId","actorId","requestHash",receipt,"confirmedAt")
      VALUES(${id}::uuid,${paymentId}::uuid,${q.id}::uuid,${seed.userId}::uuid,${seed.enrollmentId}::uuid,${context.predecessorId}::uuid,${next}::uuid,${context.predecessorCycle},${cycle},${context.module},${context.progressVersion},${medicalSessions},${batch}::uuid,${op}::uuid,${fixture.actor.id}::uuid,${hash},'{}'::jsonb,${saved}::timestamptz)`;
    await tx.$executeRaw`UPDATE public.enrollment_current_package SET "entitlementId"=${next}::uuid,"cycleNumber"=${cycle},version=${cycle + 1},"updatedAt"=${saved}::timestamptz WHERE "enrollmentId"=${seed.enrollmentId}::uuid`;
    return { id, next, op, batch, saved };
  }


  async function sourceForGrant(grantId: string): Promise<Source> {
    const grant = await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: grantId }, include: { enrollment: { include: { payment: true } } } });
    if (grant.userId !== fixture.alice.id && grant.userId !== fixture.bob.id) throw new Error("Foreign renewal fixture source refused.");
    const payment = grant.enrollment.payment;
    return { userId: grant.userId, enrollmentId: grant.enrollmentId, grantId: grant.id, checkoutId: payment.checkoutId, paymentId: payment.id, reference: payment.reference };
  }

  return { source, sourceForGrant, rollback, quote, claim, activate };
}
