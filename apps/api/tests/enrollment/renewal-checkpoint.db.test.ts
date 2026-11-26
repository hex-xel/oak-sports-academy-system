import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { checkClosedRenewalDeployment, checkRenewalFoundationSecurity } from "../../scripts/helpers/renewal-security.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";
import { medicalRedemptionFixture } from "./medical-redemption-foundation.helpers.js";
import { attendanceSource } from "../attendance/helpers.js";

const fixture = createSecurityDatabase();
const helpers = renewalFoundationFixture(fixture);
const medical = medicalRedemptionFixture(fixture);

describe("renewal catalog and explicit owned cleanup boundary", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());

  it("accepts the closed reviewed catalog without requiring runtime access to private records", async () => {
    await checkRenewalFoundationSecurity(fixture.runtime, "oak_api_test");
    await checkClosedRenewalDeployment(fixture.admin);
  });

  it.each(["grant", "function", "trigger", "constraint", "medical-scope", "profile-scope", "profile-policy", "credit-preview", "receipt-trigger", "receipt-helper", "payment-helper", "redemption-helper"] as const)("refuses metadata drift before cleanup: %s", async kind => {
    await helpers.rollback(async tx => {
      if (kind === "grant") await tx.$executeRaw`GRANT SELECT ON public.module_progress TO oak_runtime`;
      else if (kind === "function") await tx.$executeRaw`CREATE OR REPLACE FUNCTION public.oak_guard_module_progress() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $bad$ BEGIN RETURN NEW; END $bad$`;
      else if (kind === "trigger") await tx.$executeRaw`ALTER TABLE public.module_progress DISABLE TRIGGER module_progress_guard`;
      else if (kind === "constraint") await tx.$executeRaw`ALTER TABLE public.medical_credit_redemptions DROP CONSTRAINT medical_redemption_activation_source`;
      else if (kind === "medical-scope") await tx.$executeRaw`GRANT SELECT(receipt) ON public.renewal_activations TO oak_attendance_owner`;
      else if (kind === "profile-scope") await tx.$executeRaw`GRANT SELECT("dateOfBirth") ON public.student_profiles TO oak_enrollment_owner`;
      else if (kind === "profile-policy") await tx.$executeRaw`ALTER POLICY module_admin_profile_names ON public.student_profiles USING(true)`;
      else if (kind === "receipt-trigger") await tx.$executeRaw`ALTER TABLE public.payment_receipts DISABLE TRIGGER payment_receipt_guard`;
      else if (kind === "receipt-helper") await tx.$executeRaw`GRANT EXECUTE ON FUNCTION public.oak_renewal_receipt_current(uuid) TO oak_runtime`;
      else if (kind === "payment-helper") await tx.$executeRaw`GRANT EXECUTE ON FUNCTION public.oak_renewal_payment_receipt(uuid) TO oak_runtime`;
      else if (kind === "redemption-helper") await tx.$executeRaw`REVOKE EXECUTE ON FUNCTION public.oak_renewal_redeem(uuid) FROM oak_enrollment_owner`;
      else await tx.$executeRaw`GRANT EXECUTE ON FUNCTION public.oak_renewal_preview_counts() TO oak_runtime`;
      await expect(checkRenewalFoundationSecurity(tx, "oak_api_test")).rejects.toThrow("Renewal foundation security checkpoint failed");
    });
    await checkRenewalFoundationSecurity(fixture.runtime, "oak_api_test");
  });

  it("refuses an unregistered module row even for its own Student before removing any records", async () => {
    const source = await helpers.source(); const id = randomUUID();
    await fixture.admin.moduleProgress.create({ data: { id, enrollmentId: source.enrollmentId, userId: source.userId, module: 1 } });
    try {
      const users = await fixture.admin.user.count();
      await expect(fixture.reset()).rejects.toThrow("Unowned renewal dependency");
      expect(await fixture.admin.user.count()).toBe(users);
      expect(await fixture.admin.packageEntitlement.findUnique({ where: { id: source.grantId } })).not.toBeNull();
    } finally {
      // This exact intentionally unregistered ID was generated above; never discover
      // or adopt an existing row to make a failing preflight pass.
      await fixture.admin.moduleProgress.delete({ where: { id } });
    }
  });

  it("removes registered module history before its cyclic projection and original paid source", async () => {
    const source = await helpers.source(); const id = randomUUID(); const operationId = randomUUID(); const revisionId = randomUUID(); const saved = new Date();
    fixture.ownRenewalRecord("module_progress", id); fixture.ownRenewalRecord("module_progress_operations", operationId); fixture.ownRenewalRecord("module_progress_revisions", revisionId);
    await fixture.admin.$transaction(async tx => {
      await tx.moduleProgress.create({ data: { id, enrollmentId: source.enrollmentId, userId: source.userId, module: 1 } });
      await tx.moduleProgressOperation.create({ data: { operationId, actorId: fixture.actor.id, enrollmentId: source.enrollmentId,
        userId: source.userId, module: 1, action: "COMPLETE", expectedVersion: 1, requestHash: "a".repeat(64), receipt: {} } });
      await tx.moduleProgress.update({ where: { id }, data: { state: "COMPLETED", version: 2, latestRevisionId: revisionId, completedAt: saved, updatedAt: saved } });
      await tx.moduleProgressRevision.create({ data: { id: revisionId, progressId: id, enrollmentId: source.enrollmentId, userId: source.userId,
        module: 1, version: 2, oldState: "IN_PROGRESS", newState: "COMPLETED", sourcePaymentId: source.paymentId,
        actorId: fixture.actor.id, operationId, action: "COMPLETE", expectedVersion: 1, note: "Synthetic assessed completion.", dependencySnapshot: {}, createdAt: saved } });
    });
    await fixture.reset();
    expect(await fixture.admin.moduleProgress.count()).toBe(0);
    expect(await fixture.admin.moduleProgressRevision.count()).toBe(0);
    expect(await fixture.admin.moduleProgressOperation.count()).toBe(0);
    expect(await fixture.admin.packageEntitlement.count()).toBe(0);
  });

  it("cleans only registered redemption/medical/renewal dependencies in child-first order", async () => {
    const seed = await attendanceSource(fixture); const paid = await helpers.sourceForGrant(seed.aliceGrant.id);
    await fixture.admin.$transaction(async tx => {
      const credit = await medical.availableCredit(tx, seed); const quote = await helpers.quote(tx, paid);
      const claim = await helpers.claim(tx, quote); const activation = await helpers.activate(tx, paid, quote, claim, 1);
      await medical.redeem(tx, credit, activation, paid.enrollmentId);
    });
    expect(await fixture.admin.medicalCreditRedemption.count()).toBe(1);
    await expect(checkClosedRenewalDeployment(fixture.admin)).rejects.toThrow("requires owner review");
    await fixture.reset();
    expect(await fixture.admin.medicalCreditRedemption.count()).toBe(0);
    expect(await fixture.admin.medicalCarryCredit.count()).toBe(0);
    expect(await fixture.admin.renewalActivation.count()).toBe(0);
    expect(await fixture.admin.renewalCheckoutContext.count()).toBe(0);
    expect(await fixture.admin.enrollmentCurrentPackage.count()).toBe(0);
    expect(await fixture.admin.packageEntitlement.count()).toBe(0);
    await checkClosedRenewalDeployment(fixture.admin);
  });
});
