import { readModule3, writeModule3 } from "../../src/modules/enrollment/module-3.service.js";
import { createHash,randomUUID } from "node:crypto";
import {createSession} from "../../src/modules/auth/session.service.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ModuleProgressReceipt } from "@oak/shared";
import { createSecurityDatabase } from "../helpers/db.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";
import { changeModuleProgress, readModuleProgress, recoverModuleOperation } from "../../src/modules/enrollment/module-progress.service.js";
import { checkClosedRenewalDeployment } from "../../scripts/helpers/renewal-security.js";

const fixture = createSecurityDatabase({ concurrency: true }); const helpers = renewalFoundationFixture(fixture);
function own(row: ModuleProgressReceipt) {
  fixture.ownRenewalRecord("module_progress", row.progressId); fixture.ownRenewalRecord("module_progress_revisions", row.revisionId);
  fixture.ownRenewalRecord("module_progress_operations", row.operationId); return row;
}
const complete = (version = 1) => ({ operationId: randomUUID(), expectedVersion: version, confirmed: true as const, assessmentNote: "Synthetic academy assessment." });
const reverse = (version = 2) => ({ operationId: randomUUID(), expectedVersion: version, confirmed: true as const, reason: "Synthetic assessed correction." });
const change = async (input: ReturnType<typeof complete> | ReturnType<typeof reverse>, action: "COMPLETE" | "REVERSE" = "COMPLETE", module = "1") =>
  own(await fixture.asUser(fixture.actor.id, tx => changeModuleProgress(tx, fixture.alice.id, module, input, action)));
const read = (input: unknown = {}) => fixture.asUser(fixture.actor.id, tx => readModuleProgress(tx, fixture.alice.id, input));

describe("explicit assessed modules, original operations and paid dependencies", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());

  it("reads virtual initial progress without writes and completes only after an explicit assessed action", async () => {
    await helpers.source(); const value = await read();
    expect(value.modules).toMatchObject([{ module: 1, version: 1, state: "InProgress", canComplete: true }, { module: 2, version: 1, hasPaidTraining: false, canComplete: false }]);
    expect(await fixture.admin.moduleProgress.count()).toBe(0);
    const grants = await fixture.admin.packageEntitlement.findMany(); const result = await change(complete());
    expect(result.progress).toMatchObject({ module: 1, version: 2, state: "Completed" });
    expect(await fixture.admin.moduleProgressRevision.count()).toBe(1); expect(await fixture.admin.auditLog.count()).toBe(1);
    expect(await fixture.admin.packageEntitlement.findMany()).toEqual(grants);
    await checkClosedRenewalDeployment(fixture.admin);
  });

  it("keeps original receipts after correction, rejects changed replay and hides another actor's recovery", async () => {
    await helpers.source(); const input = complete(); const first = await change(input);
    expect(await change(input)).toEqual(first); await change(reverse(), "REVERSE");
    expect(await change(input)).toEqual(first);
    expect(await fixture.asUser(fixture.actor.id, tx => recoverModuleOperation(tx, input.operationId))).toEqual(first);
    await expect(change({ ...input, assessmentNote: "Different synthetic intent." })).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await fixture.admin.user.update({ where: { id: fixture.bob.id }, data: { role: "ADMIN" } });
    expect(await fixture.asUser(fixture.bob.id, tx => recoverModuleOperation(tx, input.operationId))).toBeNull();
    expect(await fixture.admin.auditLog.count()).toBe(2);
  });

  it("refuses Experienced targets and wrong roles without creating progress", async () => {
    await helpers.source(true);
    await expect(change(complete())).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await expect(fixture.asUser(fixture.bob.id, tx => changeModuleProgress(tx, fixture.alice.id, "1", complete(), "COMPLETE"))).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await fixture.admin.moduleProgress.count()).toBe(0);
  });

  it("requires applicable Module2 payment and preserves Pending/Confirmed dependencies on Module1", async () => {
    const source = await helpers.source(); await expect(change(complete(), "COMPLETE", "2")).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await change(complete()); await expect(change(complete(), "COMPLETE", "2")).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    const pending = await fixture.admin.$transaction(async tx => {
      const quote = await helpers.quote(tx, source, { module2Offer: true, module: 2, progressVersion: 2 }); return helpers.claim(tx, quote);
    });
    await expect(change(reverse(), "REVERSE")).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await fixture.admin.enrollmentPayment.update({ where: { id: pending }, data: { status: "REJECTED", version: 2, reason: "Synthetic rejection.",
      decisionOperationId: randomUUID(), decisionHash: "a".repeat(64), decidedBy: fixture.actor.id, decidedAt: new Date() } });
    await change(reverse(), "REVERSE"); await change(complete(3));
    await fixture.admin.$transaction(async tx => {
      const quote = await helpers.quote(tx, source, { module2Offer: true, module: 2, progressVersion: 4 }); const payment = await helpers.claim(tx, quote);
      await helpers.activate(tx, source, quote, payment);
    });
    await change(complete(), "COMPLETE", "2");
    expect((await read()).modules).toMatchObject([{ module: 1, state: "Completed", canReverse: false }, { module: 2, state: "Completed", canReverse: true }]);
    await expect(change(reverse(4), "REVERSE")).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await change(reverse(), "REVERSE", "2");
    await expect(change(reverse(4), "REVERSE")).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
  });

  it("records failure, retake and promotion with replay and atomic rollback", async () => {
    const source = await helpers.source();
    await change(complete());
    await fixture.admin.$transaction(async tx => {
      const quote = await helpers.quote(tx, source, { module2Offer: true, module: 2, progressVersion: 2 });
      await helpers.activate(tx, source, quote, await helpers.claim(tx, quote));
    });
    await change(complete(), "COMPLETE", "2");
    const rollback = new Error("Roll back Module 3 test records");
    const student = fixture.alice.id;
    const legacyToken=(await createSession(fixture.actor.id,{},fixture.runtime)).sessionToken;
    const legacyDigest=createHash("sha256").update(legacyToken).digest("hex");
    await expect(fixture.admin.$transaction(async tx => {
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${legacyDigest})`;
      expect(await readModule3(tx, student)).toMatchObject({ eligible: true, version: 0, promotion: null });
      const failureOperation=randomUUID();
      // Privileged rollback fixture models already-recorded historical binary decisions.
      const [oldFailure]=await tx.$queryRaw<Array<{id:string}>>`SELECT public.oak_module_3_write(${student}::uuid,${failureOperation}::uuid,0,'Failed',NULL,true) AS id`;
      const failed={id:oldFailure!.id};
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      expect(await writeModule3(tx,student,"evaluation",{operationId:failureOperation,expectedVersion:0,confirmed:true,result:"Failed"})).toEqual(failed);
      await expect(writeModule3(tx,student,"evaluation",{operationId:randomUUID(),expectedVersion:1,confirmed:true,result:"Passed"})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
      await tx.$executeRaw`RESET ROLE`;
      expect(await readModule3(tx, student)).toMatchObject({ eligible: true, version: 1, latestAttempt: { id: failed.id, result: "Failed" } });
      const passIntent = { operationId: randomUUID(), expectedVersion: 1, confirmed: true, result: "Passed" };
      const [oldPass]=await tx.$queryRaw<Array<{id:string}>>`SELECT public.oak_module_3_write(${student}::uuid,${passIntent.operationId}::uuid,1,'Passed',NULL,true) AS id`;
      const passed={id:oldPass!.id};
      await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
      expect(await writeModule3(tx, student, "evaluation", passIntent)).toEqual(passed);
      const intent = { operationId: randomUUID(), expectedVersion: 2, confirmed: true, evaluationId: passed.id };
      const promoted = await writeModule3(tx, student, "promotion", intent);
      expect(await writeModule3(tx, student, "promotion", intent)).toEqual(promoted);
      expect(await readModule3(tx, student)).toMatchObject({ eligible: false, version: 2,
        promotion: { id: promoted.id, evaluationId: passed.id, fromBelt: "White Belt", toBelt: "Yellow Belt" } });
      throw rollback;
    })).rejects.toBe(rollback);
    expect(await fixture.admin.$queryRaw`SELECT count(*)::int AS count FROM public.module_3_evaluations`).toEqual([{ count: 0 }]);
    expect(await fixture.admin.auditLog.count({ where: { action: { in: ["MODULE_3_EVALUATED", "YELLOW_BELT_PROMOTED"] } } })).toBe(0);
  });

  it("serializes competing assessed completions and rejects the stale version without duplicate audits", async () => {
    await helpers.source(); const values = await Promise.allSettled([change(complete()), change(complete())]);
    expect(values.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(values.find(row => row.status === "rejected")).toMatchObject({ reason: { code: "ENROLLMENT_CONFLICT" } });
    expect(await fixture.admin.moduleProgressRevision.count()).toBe(1); expect(await fixture.admin.auditLog.count()).toBe(1);
  });

  it("rolls projection, history, operation and audit back with the caller and preserves bounded private paging", async () => {
    await helpers.source(); const marker = new Error("Intentional owned transaction rollback.");
    await expect(fixture.asUser(fixture.actor.id, async tx => { own(await changeModuleProgress(tx, fixture.alice.id, "1", complete(), "COMPLETE")); throw marker; })).rejects.toBe(marker);
    expect(await fixture.admin.moduleProgress.count()).toBe(0); expect(await fixture.admin.moduleProgressRevision.count()).toBe(0);
    expect(await fixture.admin.moduleProgressOperation.count()).toBe(0); expect(await fixture.admin.auditLog.count()).toBe(0);
    await change(complete()); await change(reverse(), "REVERSE");
    const first = await read({ limit: 1 }); expect(first.history).toHaveLength(1); expect(first.nextCursor).not.toBeNull();
    const next = await read({ limit: 1, cursor: first.nextCursor }); expect(next.history).toHaveLength(1); expect(next.nextCursor).toBeNull();
    expect(next.history[0]?.id).not.toBe(first.history[0]?.id);
    await expect(fixture.asUser(fixture.actor.id, tx => readModuleProgress(tx, fixture.bob.id, { cursor: first.nextCursor }))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});
