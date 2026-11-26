import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { attendanceSource } from "../attendance/helpers.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";
import { medicalRedemptionFixture } from "./medical-redemption-foundation.helpers.js";

const fixture = createSecurityDatabase();
const helpers = renewalFoundationFixture(fixture);
const { availableCredit, redeem } = medicalRedemptionFixture(fixture);

describe("private single-use medical redemption destination foundation", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());

  it("closes medical destinations to runtime/platform and financial owner, with no mutable history", async () => {
    const rows = await fixture.runtime.$queryRaw<Array<{ rls: boolean; runtime: boolean; financial: boolean; attendance: boolean; mutable: boolean; exposed: boolean }>>`
      SELECT c.relrowsecurity AS rls,has_table_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS runtime,
       has_table_privilege('oak_enrollment_owner',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS financial,
       (has_table_privilege('oak_attendance_owner',c.oid,'SELECT') AND has_table_privilege('oak_attendance_owner',c.oid,'INSERT')) AS attendance,
       has_table_privilege('oak_attendance_owner',c.oid,'UPDATE,DELETE,TRUNCATE') AS mutable,
       (EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee=0) OR
        EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role') AND has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))) AS exposed
      FROM pg_class c WHERE c.oid='public.medical_credit_redemptions'::regclass`;
    expect(rows).toEqual([{ rls: true, runtime: false, financial: false, attendance: true, mutable: false, exposed: false }]);
    const guard = await fixture.runtime.$queryRaw<Array<{ owner: string; definer: boolean; fixed: boolean; executable: boolean }>>`
      SELECT pg_get_userbyid(p.proowner) AS owner,p.prosecdef AS definer,coalesce('search_path=pg_catalog, pg_temp'=ANY(p.proconfig),false) AS fixed,
       (has_function_privilege(current_user,p.oid,'EXECUTE') OR has_function_privilege('oak_enrollment_owner',p.oid,'EXECUTE') OR
        EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role') AND has_function_privilege(r.oid,p.oid,'EXECUTE'))) AS executable
      FROM pg_proc p WHERE p.oid='public.oak_check_medical_redemption()'::regprocedure`;
    expect(guard).toEqual([{ owner: "oak_attendance_owner", definer: true, fixed: true, executable: false }]);
    const scope = await fixture.runtime.$queryRaw<Array<{ identity: boolean; receipt: boolean }>>`SELECT
      has_column_privilege('oak_attendance_owner','public.renewal_activations','id','SELECT') AS identity,
      has_column_privilege('oak_attendance_owner','public.renewal_activations','receipt','SELECT') AS receipt`;
    expect(scope).toEqual([{ identity: true, receipt: false }]);
  });

  it("adds one exact session with immutable owner/decision/batch history and no source-package refund", async () => {
    const seed = await attendanceSource(fixture); const paid = await helpers.sourceForGrant(seed.aliceGrant.id);
    await helpers.rollback(async tx => {
      const credit = await availableCredit(tx, seed); const q = await helpers.quote(tx, paid);
      const claim = await helpers.claim(tx, q); const activation = await helpers.activate(tx, paid, q, claim, 1);
      await redeem(tx, credit, activation, paid.enrollmentId);
      const destination = await tx.packageEntitlement.findUniqueOrThrow({ where: { id: activation.next } });
      expect(destination).toMatchObject({ totalSessions: 11, redeemedSessions: 1, usedSessions: 0 });
      expect(await tx.packageEntitlement.findUniqueOrThrow({ where: { id: seed.aliceGrant.id } })).toEqual(seed.aliceGrant);
      expect(await tx.medicalCreditRevision.findMany({ where: { creditId: credit.id }, select: { action: true }, orderBy: { version: "asc" } })).toEqual([{ action: "EARN" }, { action: "REDEEM" }]);
      expect(await tx.medicalCarryCredit.findUniqueOrThrow({ where: { id: credit.id } })).toMatchObject({ state: "REDEEMED", version: 2 });
      await tx.$executeRaw`SET LOCAL ROLE oak_api_test`;
    });
    expect(await fixture.admin.medicalCreditRedemption.count()).toBe(0);
  });

  it("requires exact actual redemption counts and refuses integer overflow", async () => {
    const seed = await attendanceSource(fixture); const paid = await helpers.sourceForGrant(seed.aliceGrant.id);
    for (const declared of [0, 2, 2_147_483_638]) {
      await expect(helpers.rollback(async tx => {
        const credit = await availableCredit(tx, seed); const q = await helpers.quote(tx, paid);
        const claim = await helpers.claim(tx, q); const activation = await helpers.activate(tx, paid, q, claim, declared);
        await redeem(tx, credit, activation, paid.enrollmentId);
      })).rejects.toThrow();
    }
  });

  it("cannot commit Redeemed without its durable destination and REDEEM revision binding", async () => {
    const seed = await attendanceSource(fixture); const paid = await helpers.sourceForGrant(seed.aliceGrant.id);
    await expect(helpers.rollback(async tx => {
      const credit = await availableCredit(tx, seed); const q = await helpers.quote(tx, paid);
      const claim = await helpers.claim(tx, q); const activation = await helpers.activate(tx, paid, q, claim, 1);
      await redeem(tx, credit, activation, paid.enrollmentId, { skipDestination: true });
    })).rejects.toThrow();
  });

  it("rejects foreign owner, destination and decision-operation substitutions", async () => {
    const seed = await attendanceSource(fixture); const paid = await helpers.sourceForGrant(seed.aliceGrant.id);
    for (const options of [{ studentId: fixture.bob.id }, { destinationId: seed.bobGrant.id }, { operationId: randomUUID() }]) {
      await expect(helpers.rollback(async tx => {
        const credit = await availableCredit(tx, seed); const q = await helpers.quote(tx, paid);
        const claim = await helpers.claim(tx, q); const activation = await helpers.activate(tx, paid, q, claim, 1);
        await redeem(tx, credit, activation, paid.enrollmentId, options);
      })).rejects.toThrow();
    }
  });

  it("keeps a redeemed session after a structural source correction without another credit", async () => {
    const seed = await attendanceSource(fixture); const paid = await helpers.sourceForGrant(seed.aliceGrant.id);
    await helpers.rollback(async tx => {
      const credit = await availableCredit(tx, seed); const q = await helpers.quote(tx, paid);
      const claim = await helpers.claim(tx, q); const activation = await helpers.activate(tx, paid, q, claim, 1);
      await redeem(tx, credit, activation, paid.enrollmentId);
      await tx.attendanceRecord.update({ where: { id: credit.attendanceId }, data: { mark: "PRESENT", absenceEpisodeId: null, version: 2 } });
      expect(await tx.packageEntitlement.findUniqueOrThrow({ where: { id: activation.next } })).toMatchObject({ totalSessions: 11, redeemedSessions: 1 });
      expect(await tx.medicalCarryCredit.findUniqueOrThrow({ where: { id: credit.id } })).toMatchObject({ state: "REDEEMED", sourceDecisionId: credit.sourceDecisionId });
      expect(await tx.medicalCreditRedemption.count()).toBe(1);
    });
  });

  it("permanently rejects reactivation, voiding, another EARN, repeated redemption and history edits", async () => {
    const seed = await attendanceSource(fixture); const paid = await helpers.sourceForGrant(seed.aliceGrant.id);
    for (const attempt of ["AVAILABLE", "VOID", "EARN", "duplicate", "edit"] as const) {
      await expect(helpers.rollback(async tx => {
        const credit = await availableCredit(tx, seed); const q = await helpers.quote(tx, paid);
        const claim = await helpers.claim(tx, q); const activation = await helpers.activate(tx, paid, q, claim, 1);
        const destination = await redeem(tx, credit, activation, paid.enrollmentId);
        if (attempt === "AVAILABLE" || attempt === "VOID") {
          await tx.medicalCarryCredit.update({ where: { id: credit.id }, data: { state: attempt, version: 3 } });
        } else if (attempt === "EARN") {
          await tx.medicalCreditRevision.create({ data: { id: randomUUID(), creditId: credit.id, attendanceId: credit.attendanceId,
            studentId: credit.studentId, entitlementId: credit.entitlementId, episodeId: credit.episodeId,
            sourceDecisionId: credit.sourceDecisionId, version: 3, action: "EARN", operationId: randomUUID(), actorId: fixture.actor.id } });
        } else if (attempt === "duplicate") {
          await tx.medicalCreditRedemption.create({ data: { ...destination!, id: randomUUID() } });
        } else await tx.medicalCreditRedemption.update({ where: { id: destination!.id }, data: { redeemedAt: new Date() } });
      })).rejects.toThrow();
    }
  });

  it("cannot redeem a Void credit even when its old approved absence is still structurally present", async () => {
    const seed = await attendanceSource(fixture); const paid = await helpers.sourceForGrant(seed.aliceGrant.id);
    await expect(helpers.rollback(async tx => {
      const credit = await availableCredit(tx, seed);
      const voided = await tx.medicalCarryCredit.update({ where: { id: credit.id }, data: { state: "VOID", version: 2 } });
      const q = await helpers.quote(tx, paid); const claim = await helpers.claim(tx, q);
      const activation = await helpers.activate(tx, paid, q, claim, 1);
      await redeem(tx, voided, activation, paid.enrollmentId);
    })).rejects.toThrow();
  });
});
