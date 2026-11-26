import { z } from "zod";

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const version = z.number().int().min(1).max(2_147_483_647);
const reason = z.string().trim().min(1).max(300);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});
const paging = {
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(1024).regex(/^[A-Za-z0-9_-]+$/).optional(),
  activity: z.enum(["background", "interactive"]).default("background"),
};
const change = z.object({
  assignmentId: uuid, expectedAttendanceVersion: version.or(z.literal(0)),
  mark: z.enum(["Unmarked", "Present", "Absent"]), correctionReason: reason.optional(),
}).strict().refine(value => value.expectedAttendanceVersion === 0
  ? value.mark !== "Unmarked"
  : value.correctionReason !== undefined);

/** Strict atomic batch input; DB must recheck actual versions, ownership, time and no-ops. */
export const attendanceMarksSchema = z.object({
  operationId: uuid, expectedSessionVersion: version, confirmed: z.literal(true),
  changes: z.array(change).min(1).max(10).refine(rows => new Set(rows.map(row => row.assignmentId)).size === rows.length),
}).strict();
/** Own current-Absent submission; no client review state, package, credit or URL accepted. */
export const absenceExplanationSchema = z.object({
  operationId: uuid, expectedAttendanceVersion: version,
  explanation: z.string().trim().min(1).max(500), evidenceId: uuid.optional(),
}).strict();
/** Version-bound explicit Admin review; medical qualification is an authorized decision. */
export const absenceDecisionSchema = z.object({
  operationId: uuid, expectedRequestVersion: version, expectedAttendanceVersion: version,
  decision: z.enum(["ApproveMedical", "Reject"]), reason, confirmed: z.literal(true),
}).strict();
/** Admin Manila-day listing; no ownership override or unbounded history request. */
export const attendanceSessionsQuerySchema = z.object({ date: date.refine(value => value >= "1900-01-01" && value <= "9998-12-31"), ...paging }).strict();
/** Selected Admin class has no query ownership/filter overrides; reads default to nonrenewing background. */
export const attendanceDetailQuerySchema = z.object({ activity: paging.activity }).strict();
/** Own inclusive date range, limited to 42 days; cursor scope still requires server checking. */
export const attendanceRangeSchema = z.object({ from: date, to: date, ...paging }).strict().refine(value => {
  const days = (Date.parse(value.to) - Date.parse(value.from)) / 86_400_000;
  return days >= 0 && days < 42;
});
/** Own summary has range/activity only; pagination and status filters cannot affect its denominator. */
export const attendanceSummaryQuerySchema = z.object({ from: date, to: date, activity: paging.activity }).strict().refine(value => {
  const days = (Date.parse(value.to) - Date.parse(value.from)) / 86_400_000;
  return value.from >= "1900-01-01" && value.to <= "9998-12-31" && days >= 0 && days < 42;
});
/** Own same-episode request history has a bounded UUID cursor, no ownership or status override. */
export const ownAbsenceRequestQuerySchema = z.object({ limit: paging.limit, cursor: uuid.optional(), activity: paging.activity }).strict();
/** Own history filter; private classmates and arbitrary user IDs are never query options. */
export const attendanceHistoryQuerySchema = z.object({
  from: date, to: date, filter: z.enum(["all", "present", "absent", "unmarked"]).default("all"), ...paging,
}).strict().refine(value => {
  const days = (Date.parse(value.to) - Date.parse(value.from)) / 86_400_000;
  return value.from >= "1900-01-01" && value.to <= "9998-12-31" && days >= 0 && days < 42;
});
/** Admin review queue; superseded history belongs to authorized detail reads. */
export const absenceQueueQuerySchema = z.object({ state: z.enum(["Pending", "Approved", "Rejected"]).optional(), ...paging }).strict();
/** Upload metadata only; the existing bounded binary decoder must validate the actual bytes. */
export const absenceEvidenceMetadataSchema = z.object({ operationId: uuid, expectedAttendanceVersion: version }).strict();
