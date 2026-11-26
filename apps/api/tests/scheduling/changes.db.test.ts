import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SchedulingDraftReceipt, SchedulingPublicationReceipt, SchedulingChangeReceipt } from "@oak/shared";
import { createSecurityDatabase } from "../helpers/db.js";
import { paidSchedulingFixture } from "./helpers.js";
import { createTrainingDraft, publishTrainingSession, reviseTrainingSession, cancelTrainingSession } from "../../src/modules/scheduling/scheduling.service.js";
import { getSchedulingOperation } from "../../src/modules/scheduling/scheduling-admin.service.js";
import { getNextOwnSession, listOwnScheduleChanges } from "../../src/modules/scheduling/student-schedule.service.js";
import { verifyAuditChain } from "../../src/modules/audit/audit.service.js";

const fixture = createSecurityDatabase({ concurrency: true });
function operation() { const id = randomUUID(); fixture.ownSchedulingRecord("scheduling_operations", id); return id; }
function own<T extends SchedulingDraftReceipt | SchedulingPublicationReceipt | SchedulingChangeReceipt>(receipt: T): T {
  fixture.ownSchedulingRecord("group_training_sessions", receipt.targetId); fixture.ownSchedulingRecord("schedule_revisions", receipt.revisionId);
  receipt.assignmentIds.forEach(id => fixture.ownSchedulingRecord("session_assignments", id));
  if ("releasedAssignmentIds" in receipt) receipt.releasedAssignmentIds.forEach(id => fixture.ownSchedulingRecord("session_assignments", id));
  if ("eventIds" in receipt) receipt.eventIds.forEach(id => fixture.ownSchedulingRecord("schedule_recipient_events", id));
  return receipt;
}
async function ready(count = 3) {
  const seed = await paidSchedulingFixture(fixture, count);
  const input = { ...seed.input, studentIds: seed.studentIds.slice(0, 3), operationId: operation() };
  const draft = own(await fixture.asUser(fixture.actor.id, tx => createTrainingDraft(tx, input)));
  return { ...seed, input, draft };
}
async function publish(seed: Awaited<ReturnType<typeof ready>>) {
  return own(await fixture.asUser(fixture.actor.id, tx => publishTrainingSession(tx, seed.draft.targetId,
    { operationId: operation(), expectedVersion: seed.draft.version, confirmed: true })));
}
async function stateOf(id: string) {
  return {
    session: await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id } }),
    assignments: await fixture.admin.sessionAssignment.findMany({ where: { sessionId: id }, orderBy: { id: "asc" } }),
    revisions: await fixture.admin.scheduleRevision.findMany({ where: { sessionId: id }, orderBy: { version: "asc" } }),
    operations: await fixture.admin.schedulingOperation.findMany({ where: { targetId: id }, orderBy: { operationId: "asc" } }),
    events: await fixture.admin.scheduleRecipientEvent.findMany({ where: { sessionId: id }, orderBy: { id: "asc" } }),
    audit: await fixture.admin.auditLog.findMany({ orderBy: { id: "asc" } }),
    grants: await fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } }),
  };
}
function signal<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function verifyStoredAudit(rows: Awaited<ReturnType<typeof stateOf>>["audit"]): boolean {
  const ordered: typeof rows = []; let previous = "0".repeat(64);
  // Hash links, rather than UUID or millisecond timestamp ties, define chain order.
  for (let index = 0; index < rows.length; index++) {
    const matches = rows.filter(row => row.previousHash === previous); if (matches.length !== 1) return false;
    const row = matches[0]!; ordered.push(row); previous = row.currentHash;
  }
  return verifyAuditChain(ordered).valid;
}
describe("future session revision/cancellation restricted transactions", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());

  it.each(["revision", "cancellation"] as const)("allows only one winner for competing revision/%s and preserves the loser's version boundary", async competitor => {
    const seed = await ready(); const published = await publish(seed);
    const changedInput = { ...seed.input, operationId: operation(), expectedVersion: 2, confirmed: true, reason: "Synthetic competing revision",
      startsAt: new Date(Date.parse(seed.input.startsAt) + 2 * 3_600_000).toISOString() };
    const cancelInput = { operationId: operation(), expectedVersion: 2, confirmed: true, reason: "Synthetic competing cancellation" };
    const outcomes = await Promise.allSettled([
      fixture.asUser(fixture.actor.id, tx => reviseTrainingSession(tx, published.targetId, changedInput)).then(own),
      fixture.asUser(fixture.actor.id, tx => competitor === "revision"
        ? reviseTrainingSession(tx, published.targetId, { ...changedInput, operationId: cancelInput.operationId, reason: cancelInput.reason })
        : cancelTrainingSession(tx, published.targetId, cancelInput)).then(own),
    ]);
    expect(outcomes.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find(row => row.status === "rejected")).toMatchObject({ reason: { code: "SCHEDULE_CONFLICT" } });
    const committed = await stateOf(published.targetId);
    expect(committed.session.version).toBe(3); expect(committed.revisions).toHaveLength(3); expect(committed.events).toHaveLength(6);
    expect(committed.operations.filter(row => row.operationId === changedInput.operationId || row.operationId === cancelInput.operationId)).toHaveLength(1);
    expect(verifyStoredAudit(committed.audit)).toBe(true);
  });

  it.each(["revise", "cancel"] as const)("coalesces concurrent identical %s replay and rejects changed input reuse", async action => {
    const seed = await ready(); const published = await publish(seed);
    const input = { ...seed.input, operationId: operation(), expectedVersion: 2, confirmed: true, reason: "Synthetic exact replay" };
    const change = (reason: string) => fixture.asUser(fixture.actor.id, tx => action === "revise"
      ? reviseTrainingSession(tx, published.targetId, { ...input, reason })
      : cancelTrainingSession(tx, published.targetId, { operationId: input.operationId, expectedVersion: 2, confirmed: true, reason })).then(own);
    const [first, second] = await Promise.all([change(input.reason), change(input.reason)]); expect(first).toEqual(second);
    const before = await stateOf(published.targetId);
    await expect(change("Changed operation payload")).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    expect(await stateOf(published.targetId)).toEqual(before);
    expect(before.revisions).toHaveLength(3); expect(before.operations.filter(row => row.operationId === input.operationId)).toHaveLength(1);
  });

  it.each(["coach", "age", "weekday", "paid-validity"] as const)("rechecks current %s eligibility for the complete final roster without partial writes", async boundary => {
    const seed = await ready(); const published = await publish(seed);
    let startsAt = seed.input.startsAt;
    if (boundary === "coach") await fixture.admin.schedulingCoach.update({ where: { id: seed.coach.id }, data: { active: false, version: 2 } });
    if (boundary === "age") {
      const dob = new Date(seed.session.startsAt); dob.setUTCFullYear(dob.getUTCFullYear() - 16);
      await fixture.admin.studentProfile.updateMany({ where: { application: { userId: fixture.alice.id } }, data: { dateOfBirth: dob } });
    }
    if (boundary === "weekday") {
      const weekend = new Date(seed.session.startsAt); while (weekend.getUTCDay() !== 6) weekend.setUTCDate(weekend.getUTCDate() + 1);
      startsAt = weekend.toISOString();
    }
    if (boundary === "paid-validity") {
      const after = new Date(seed.aliceGrant.endsAt.getTime() + 86_400_000); after.setUTCHours(1, 0, 0, 0); startsAt = after.toISOString();
      await fixture.admin.schedulingAvailability.updateMany({ where: { OR: [{ coachId: seed.coach.id }, { areaId: seed.area.id }] },
        data: { endsAt: new Date(after.getTime() + 90 * 60_000), version: { increment: 1 } } });
    }
    const before = await stateOf(published.targetId);
    await expect(fixture.asUser(fixture.actor.id, tx => reviseTrainingSession(tx, published.targetId,
      { ...seed.input, startsAt, operationId: operation(), expectedVersion: 2, confirmed: true, reason: "Synthetic eligibility recheck" }))).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    expect(await stateOf(published.targetId)).toEqual(before);
  });

  it.each(["revise", "cancel"] as const)("rolls all %s effects back when its recipient event insert is rejected", async action => {
    const seed = await ready(); const published = await publish(seed); const before = await stateOf(published.targetId);
    const session = await fixture.admin.session.findFirstOrThrow({ where: { userId: fixture.actor.id, revokedAt: null }, orderBy: { createdAt: "desc" } });
    const operationId = operation();
    await expect(fixture.admin.$transaction(async tx => {
      // Rollback-only fault injection on the marked disposable DB. DDL and role change
      // share the failing transaction, so no test trigger/constraint survives a crash.
      const identity = await tx.$queryRaw<Array<{ db: string; role: string }>>`SELECT current_database() AS db,current_user AS role`;
      if (identity[0]?.db !== "oak_auth_test" || identity[0]?.role !== "postgres") throw new Error("Disposable fault injection refused.");
      if (action === "revise") await tx.$executeRaw`ALTER TABLE public.schedule_recipient_events ADD CONSTRAINT oak_t019_event_failure CHECK(kind<>'CHANGED')`;
      else await tx.$executeRaw`ALTER TABLE public.schedule_recipient_events ADD CONSTRAINT oak_t019_event_failure CHECK(kind<>'CANCELLED')`;
      await tx.$executeRaw`SET LOCAL ROLE oak_api_test`;
      await tx.$queryRaw`SELECT id FROM public.oak_set_session_context(${session.tokenHash})`;
      const role = await tx.$queryRaw<Array<{ role: string }>>`SELECT current_user AS role`; expect(role[0]?.role).toBe("oak_api_test");
      if (action === "revise") await reviseTrainingSession(tx, published.targetId, { ...seed.input, startsAt: new Date(Date.parse(seed.input.startsAt) + 2 * 3_600_000).toISOString(), operationId, expectedVersion: 2, confirmed: true, reason: "Synthetic failed event" });
      else await cancelTrainingSession(tx, published.targetId, { operationId, expectedVersion: 2, confirmed: true, reason: "Synthetic failed event" });
      throw new Error("Expected event constraint was not enforced; rollback required.");
    })).rejects.toMatchObject({ code: "P2010", meta: { code: "23514" } });
    expect(await stateOf(published.targetId)).toEqual(before);
    const constraints = await fixture.admin.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) FROM pg_constraint WHERE conname='oak_t019_event_failure'`;
    expect(constraints[0]?.count).toBe(0n);
  });

  it.each(["revise", "cancel"] as const)("rechecks the start cutoff after a blocked %s acquires the scheduling lock", async action => {
    const seed = await ready(); const published = await publish(seed);
    const clocks = await fixture.admin.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
    const startsAt = new Date(clocks[0]!.now.getTime() + 2500);
    // Structural read-boundary fixture, not an operational reschedule. Expected version
    // matches this row; failure must come from elapsed DB time after the lock wait.
    await fixture.admin.groupTrainingSession.update({ where: { id: published.targetId }, data: { startsAt, endsAt: new Date(startsAt.getTime() + 90 * 60_000), version: 3 } });
    const before = await stateOf(published.targetId); const locked = signal<void>(); const release = signal<void>(); const attempted = signal<number>();
    const blocker = fixture.runtime.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0))`;
      locked.resolve(); await release.promise;
    }, { timeout: 10_000 });
    let work: Promise<SchedulingChangeReceipt> | undefined;
    try {
      await Promise.race([locked.promise, blocker]);
      work = fixture.asUser(fixture.actor.id, async tx => {
        const pids = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`; attempted.resolve(pids[0]!.pid);
        return action === "revise" ? reviseTrainingSession(tx, published.targetId, { ...seed.input, operationId: operation(), expectedVersion: 3, confirmed: true, reason: "Synthetic cutoff" })
          : cancelTrainingSession(tx, published.targetId, { operationId: operation(), expectedVersion: 3, confirmed: true, reason: "Synthetic cutoff" });
      }).then(own);
      // Attach rejection handling before awaiting barriers; no unhandled failure is left running.
      const settled = work.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
      const pid = await Promise.race([attempted.promise, settled.then(result => {
        if (!result.ok) throw result.error; throw new Error("Operation completed before the blocked-writer check.");
      })]); let waiting = false;
      for (let index = 0; index < 100 && !waiting; index++) {
        const rows = await fixture.admin.$queryRaw<Array<{ waiting: boolean; before_start: boolean }>>`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid=${pid}::integer AND locktype='advisory' AND NOT granted) AS waiting,clock_timestamp()<${startsAt}::timestamptz AS before_start`;
        waiting = rows[0]?.waiting === true;
        if (waiting) expect(rows[0]?.before_start).toBe(true);
        else await new Promise(done => setTimeout(done, 10));
      }
      expect(waiting).toBe(true);
      await fixture.admin.$queryRaw`SELECT 1 AS elapsed FROM pg_sleep(greatest(0,extract(epoch FROM (${startsAt}::timestamptz-clock_timestamp())))+0.1)`;
      release.resolve(); await blocker;
      expect(await settled).toMatchObject({ ok: false, error: { code: "SCHEDULE_CONFLICT" } });
    } finally { release.resolve(); await Promise.allSettled([blocker, ...(work ? [work] : [])]); }
    expect(await stateOf(published.targetId)).toEqual(before);
  }, 15_000);

  it("revalidates and changes public details atomically, with own historical events and immutable replay", async () => {
    const seed = await ready(); const published = await publish(seed);
    const balances = await fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } });
    const startsAt = new Date(Date.parse(seed.input.startsAt) + 2 * 3_600_000).toISOString();
    const input = { ...seed.input, startsAt, operationId: operation(), expectedVersion: published.version, reason: "Synthetic timetable change", confirmed: true };
    const changed = own(await fixture.asUser(fixture.actor.id, tx => reviseTrainingSession(tx, published.targetId, input)));
    expect(changed).toMatchObject({ status: "Published", version: 3, releasedAssignmentIds: [] }); expect(changed.eventIds).toHaveLength(3);
    const events = await fixture.admin.scheduleRecipientEvent.findMany({ where: { revisionId: changed.revisionId } });
    expect(events.every(row => row.kind === "CHANGED")).toBe(true);
    const feed = await fixture.asUser(fixture.alice.id, tx => listOwnScheduleChanges(tx, { limit: 50 }));
    const ownEvent = feed.items.find(row => row.revisionId === changed.revisionId);
    expect(ownEvent?.before?.startsAt).toBe(seed.input.startsAt); expect(ownEvent?.after.startsAt).toBe(startsAt);
    expect(JSON.stringify(feed)).not.toMatch(/studentIds|eligibilitySnapshot|entitlementId|requestHash|roster/);
    expect(await fixture.asUser(fixture.actor.id, tx => reviseTrainingSession(tx, published.targetId, input))).toEqual(changed);
    expect(await fixture.asUser(fixture.actor.id, tx => getSchedulingOperation(tx, input.operationId))).toEqual({ found: true, receipt: changed });
    expect(await fixture.admin.scheduleRecipientEvent.count({ where: { revisionId: changed.revisionId } })).toBe(3);
    expect(await fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } })).toEqual(balances);
    expect(verifyAuditChain(await fixture.admin.auditLog.findMany()).valid).toBe(true);
  });

  it("notifies only added/removed recipients for a roster-only revision and reactivates the same assignment", async () => {
    const seed = await ready(4); const published = await publish(seed);
    const change = { ...seed.input, studentIds: seed.studentIds.slice(1), operationId: operation(), expectedVersion: published.version, confirmed: true, reason: "Synthetic roster correction" };
    const changed = own(await fixture.asUser(fixture.actor.id, tx => reviseTrainingSession(tx, published.targetId, change)));
    expect(changed.assignmentIds).toHaveLength(3); expect(changed.releasedAssignmentIds).toHaveLength(1); expect(changed.eventIds).toHaveLength(2);
    const removed = await fixture.admin.sessionAssignment.findUniqueOrThrow({ where: { id: changed.releasedAssignmentIds[0]! } });
    expect(removed).toMatchObject({ studentId: fixture.alice.id, state: "RELEASED", releaseReason: change.reason });
    const events = await fixture.admin.scheduleRecipientEvent.findMany({ where: { revisionId: changed.revisionId } });
    expect(events.map(row => row.kind).sort()).toEqual(["ASSIGNED", "CANCELLED"]);
    expect(await fixture.asUser(fixture.alice.id, tx => getNextOwnSession(tx, new Date()))).toBeNull();
    const readded = own(await fixture.asUser(fixture.actor.id, tx => reviseTrainingSession(tx, published.targetId,
      { ...seed.input, operationId: operation(), expectedVersion: changed.version, confirmed: true, reason: "Synthetic restored roster" })));
    expect(readded.assignmentIds).toContain(removed.id); expect(readded.eventIds).toHaveLength(2);
    expect(await fixture.admin.sessionAssignment.count({ where: { sessionId: published.targetId, studentId: fixture.alice.id } })).toBe(1);
  });

  it("cancels Published classes terminally and releases reservations without touching balances", async () => {
    const seed = await ready(); const published = await publish(seed);
    const balances = await fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } });
    const input = { operationId: operation(), expectedVersion: published.version, confirmed: true, reason: "Synthetic class cancellation" };
    const cancelled = own(await fixture.asUser(fixture.actor.id, tx => cancelTrainingSession(tx, published.targetId, input)));
    expect(cancelled).toMatchObject({ status: "Cancelled", assignmentIds: [], version: 3 }); expect(cancelled.releasedAssignmentIds).toHaveLength(3); expect(cancelled.eventIds).toHaveLength(3);
    expect(await fixture.asUser(fixture.actor.id, tx => cancelTrainingSession(tx, published.targetId, input))).toEqual(cancelled);
    expect(await fixture.asUser(fixture.alice.id, tx => getNextOwnSession(tx, new Date()))).toBeNull();
    const feed = await fixture.asUser(fixture.alice.id, tx => listOwnScheduleChanges(tx, {}));
    expect(feed.items.find(row => row.revisionId === cancelled.revisionId)).toMatchObject({ kind: "Cancelled", after: { status: "Cancelled", cancellationReason: input.reason } });
    await expect(fixture.asUser(fixture.actor.id, tx => cancelTrainingSession(tx, published.targetId, { ...input, operationId: operation(), expectedVersion: 3 }))).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    expect(await fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } })).toEqual(balances);
  });

  it("cancels an unpublished Draft with audit/history only and rejects unsafe Published edits", async () => {
    const seed = await ready();
    const cancelled = own(await fixture.asUser(fixture.actor.id, tx => cancelTrainingSession(tx, seed.draft.targetId,
      { operationId: operation(), expectedVersion: 1, confirmed: true, reason: "Synthetic draft abandoned" })));
    expect(cancelled.eventIds).toEqual([]); expect(cancelled.releasedAssignmentIds).toHaveLength(3);
    const fresh = own(await fixture.asUser(fixture.actor.id, tx => createTrainingDraft(tx, { ...seed.input, operationId: operation() })));
    const published = own(await fixture.asUser(fixture.actor.id, tx => publishTrainingSession(tx, fresh.targetId, { operationId: operation(), expectedVersion: 1, confirmed: true })));
    const input = { ...seed.input, operationId: operation(), expectedVersion: published.version, confirmed: true, reason: "Synthetic invalid removal", studentIds: [fixture.alice.id, fixture.bob.id] };
    await expect(fixture.asUser(fixture.actor.id, tx => reviseTrainingSession(tx, published.targetId, input))).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    await expect(fixture.asUser(fixture.alice.id, tx => cancelTrainingSession(tx, published.targetId, { operationId: operation(), expectedVersion: 2, confirmed: true, reason: "Forbidden" }))).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await fixture.admin.schedulingOperation.count({ where: { operationId: input.operationId } })).toBe(0);
    expect((await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id: published.targetId } })).version).toBe(2);
  });
});
