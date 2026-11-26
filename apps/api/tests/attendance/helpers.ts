import { randomUUID } from "node:crypto";
import type { AttendanceMarkReceipt, MarkAttendanceRequest } from "@oak/shared";
import type { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "../scheduling/helpers.js";

/** Guarded disposable fixture only; never accepts a shared development client. */
export type AttendanceTestFixture = ReturnType<typeof createSecurityDatabase>;

/**
 * Seed an ended structural Published source; publication business acceptance belongs to scheduling tests.
 * @param fixture Connected/reset explicitly marked disposable fixture.
 * @returns Owned paid sources/assignments, with enough time for another nonoverlapping ended class.
 * @throws On fixture/source constraint failure. Inserts only registered synthetic fixture data.
 */
export function attendanceSource(fixture: AttendanceTestFixture) {
  return schedulingFixture(fixture, { confirmationAt: new Date(Date.now() - 2 * 86_400_000), sessionAt: new Date(Date.now() - 6 * 3_600_000) });
}

/**
 * Add a second ended class against Alice's same original package for cross-class accounting tests.
 * @param fixture Guarded fixture. @param source Its own existing structural source.
 * @param publishedAssignment False only for an explicitly unpublishable negative source fixture.
 * @returns Registered class and assignment IDs; no runtime publication is claimed.
 * @throws On source/ownership failure. Inserts no account, provider or real-person data.
 */
export async function secondAttendanceClass(fixture: AttendanceTestFixture, source: Awaited<ReturnType<typeof attendanceSource>>, publishedAssignment = true) {
  const startsAt = new Date(source.session.endsAt.getTime() + 30 * 60_000);
  const session = await fixture.admin.groupTrainingSession.create({ data: { id: source.owned("group_training_sessions"),
    ageBandId: source.band.id, ageBandVersion: 1, coachId: source.coach.id, areaId: source.area.id, studentType: "NEW_WHITE_BELT",
    startsAt, endsAt: new Date(startsAt.getTime() + 90 * 60_000), state: "PUBLISHED", publishedAt: new Date(),
    displaySnapshot: { coachName: source.coach.displayName, areaName: source.area.displayName }, createdById: fixture.actor.id, updatedById: fixture.actor.id } });
  const assignment = await fixture.admin.sessionAssignment.create({ data: { id: source.owned("session_assignments"),
    sessionId: session.id, studentId: fixture.alice.id, entitlementId: source.aliceGrant.id,
    eligibilitySnapshot: {}, publishedAt: publishedAssignment ? new Date() : null, createdById: fixture.actor.id } });
  return { session, assignment };
}

/**
 * Register a fresh operation before requesting a mutation; an explicit ID supports replay tests.
 * @param fixture Guarded fixture. @param changes Explicit reviewed assignment choices.
 * @param operationId Fresh generated ID or this fixture's original operation.
 * @returns Confirmed version-one class request. No DB/network call occurs.
 * @throws If fixture ownership registration refuses the ID. Does not adopt existing records.
 */
export function attendanceInput(fixture: AttendanceTestFixture, changes: MarkAttendanceRequest["changes"], operationId: string = randomUUID()): MarkAttendanceRequest {
  fixture.ownAttendanceRecord("attendance_operations", operationId);
  return { operationId, expectedSessionVersion: 1, confirmed: true, changes };
}

/**
 * Track IDs only from this fixture's successful authoritative mutation receipt.
 * @param fixture Guarded fixture. @param receipt Original committed own test receipt.
 * @returns The same receipt; no SQL lookup or adoption of discovered data occurs.
 * @throws On malformed/foreign registry input. Updates only the fixture's in-memory ownership registry.
 */
export function ownAttendanceResult(fixture: AttendanceTestFixture, receipt: AttendanceMarkReceipt): AttendanceMarkReceipt {
  for (const row of receipt.changes) {
    fixture.ownAttendanceRecord("attendance_records", row.attendanceId);
    fixture.ownAttendanceRecord("attendance_revisions", row.revisionId);
    fixture.ownAttendanceRecord("package_session_entries", row.entryId);
    if (row.medicalCreditRevisionId) fixture.ownAttendanceRecord("medical_credit_revisions", row.medicalCreditRevisionId);
  }
  return receipt;
}

/**
 * Capture ordered business state after requests settle, excluding expected session activity changes.
 * @param fixture Guarded synthetic fixture, with no concurrent external writers.
 * @returns Paid grants, current/history/journal/receipt/audit rows for exact rollback assertions.
 * @throws Read failures unchanged. No writes, output/logging or remote access.
 */
export async function attendanceSnapshot(fixture: AttendanceTestFixture) {
  const [grants, records, revisions, entries, operations, audit] = await Promise.all([
    fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } }),
    fixture.admin.attendanceRecord.findMany({ orderBy: { id: "asc" } }),
    fixture.admin.attendanceRevision.findMany({ orderBy: { id: "asc" } }),
    fixture.admin.packageSessionEntry.findMany({ orderBy: { id: "asc" } }),
    fixture.admin.attendanceOperation.findMany({ orderBy: { operationId: "asc" } }),
    fixture.admin.auditLog.findMany({ orderBy: { id: "asc" } }),
  ]);
  return { grants, records, revisions, entries, operations, audit };
}
