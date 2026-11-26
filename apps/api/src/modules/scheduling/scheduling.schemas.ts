import { z } from "zod";

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const version = z.number().int().min(1).max(2_147_483_647);
const instant = z.string().datetime({ precision: 3 }).refine(value => {
  const time = new Date(value);
  return Number.isFinite(time.getTime()) && time.toISOString() === value;
});
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const time = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(time.getTime()) && time.toISOString().slice(0, 10) === value;
});
const reason = z.string().trim().min(1).max(300);
const activity = z.enum(["background", "interactive"]).default("background");
/** Read-only Admin request; only a paid Student and canonical Monday Manila week, never weights or rosters. */
export const schedulingRecommendationSchema = z.object({ studentId: uuid, weekStart: date.refine(value => new Date(`${value}T00:00:00Z`).getUTCDay() === 1) }).strict();
const finalState = {
  operationId: uuid, startsAt: instant, endsAt: instant.optional(), ageBandId: uuid, coachId: uuid, areaId: uuid,
  studentType: z.enum(["newly-white-belt", "experienced"]), program: z.enum(["kyorugi", "poomsae", "mixed"]).optional(),
  classType: z.enum(["GROUP","ELITE"]).optional(), module: z.number().int().min(1).max(2).optional(), capacity: z.number().int().min(1).max(10),
  studentIds: z.array(uuid).max(10).refine(ids => new Set(ids).size === ids.length),
};
const programMatches = (value: { studentType: string; program?: string | undefined }) =>
  value.studentType === "newly-white-belt" ? value.program === undefined : value.program !== undefined;
const classMatches = (value: { classType?: string | undefined; module?: number | undefined; studentType: string; capacity: number; studentIds: string[] }) =>
  (value.module === undefined || (value.studentType === "newly-white-belt" && value.classType !== "ELITE")) &&
  (value.classType === "ELITE" ? value.studentType === "experienced" && value.capacity === 1 && value.studentIds.length <= 1 : value.capacity >= 3);
const intervalValid = (value: { startsAt: string; endsAt?: string | undefined }) => value.endsAt === undefined ||
  (Date.parse(value.endsAt) > Date.parse(value.startsAt) && (Date.parse(value.endsAt) - Date.parse(value.startsAt)) % 60_000 === 0);

/** Strict Draft choices; publication, paid/time/resource eligibility require later DB validation. */
export const trainingSessionCreateSchema = z.object(finalState).strict().refine(programMatches).refine(intervalValid).refine(classMatches);
/** Draft-only final roster replacement; no published-change or lifecycle fields. */
export const trainingDraftUpdateSchema = z.object({ ...finalState, expectedVersion: version }).strict().refine(programMatches).refine(intervalValid).refine(classMatches);
/** Admin candidate preview for a saved future Draft/Published class; bounded names and UUID cursor. */
export const schedulingEligibleQuerySchema = z.object({ sessionId: uuid, cursor: uuid.optional(), eligibleOnly: z.enum(["true", "false"]).default("false"),
  search: z.string().trim().min(1).max(80).optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }).strict();
/** Full versioned final state; service independently requires reason/confirmation for Published edits. */
export const trainingSessionUpdateSchema = z.object({ ...finalState, expectedVersion: version,
  confirmed: z.literal(true).optional(), reason: reason.optional() }).strict().refine(programMatches).refine(intervalValid).refine(classMatches);
/** Published final-state replacement always requires explicit confirmation and a nonempty reason. */
export const trainingSessionReviseSchema = z.object({ ...finalState, expectedVersion: version,
  confirmed: z.literal(true), reason }).strict().refine(programMatches).refine(intervalValid).refine(classMatches);
/** Explicit future publication; client cannot supply ownership, counts or entitlement. */
export const trainingSessionPublishSchema = z.object({ operationId: uuid, expectedVersion: version, confirmed: z.literal(true) }).strict();
/** Explicit terminal cancellation reason/version; no automatic lifecycle or attendance effect. */
export const trainingSessionCancelSchema = z.object({ operationId: uuid, expectedVersion: version, confirmed: z.literal(true), reason }).strict();
/** Bounded own/Admin range, including at most six calendar grid weeks. */
export const scheduleRangeSchema = z.object({ from: date, to: date, activity,
  cursor: uuid.optional(), limit: z.coerce.number().int().min(1).max(50).default(20),
}).strict().refine(value => {
  const days = (Date.parse(value.to) - Date.parse(value.from)) / 86_400_000;
  return days >= 0 && days < 42;
});
/** Separate own-event cursor; never an arbitrary target account. */
export const scheduleChangesQuerySchema = z.object({ cursor: uuid.optional(), activity,
  limit: z.coerce.number().int().min(1).max(50).default(20) }).strict();
/** Profile creation has no login/permission/availability authority. */
export const schedulingResourceCreateSchema = z.object({ operationId: uuid, displayName: z.string().trim().min(1).max(120) }).strict();
/** Versioned resource update; configuration workflow rejects deactivation invalidating held sessions. */
export const schedulingResourceUpdateSchema = z.object({ operationId: uuid, expectedVersion: version,
  displayName: z.string().trim().min(1).max(120), active: z.boolean() }).strict();
const windowFields = { operationId: uuid, coachId: uuid.optional(), areaId: uuid.optional(), startsAt: instant, endsAt: instant };
const windowValid = (value: { coachId?: string | undefined; areaId?: string | undefined; startsAt: string; endsAt: string }) =>
  Boolean(value.coachId) !== Boolean(value.areaId) && Date.parse(value.endsAt) > Date.parse(value.startsAt);
/** Explicit dated window for exactly one resource; no default operational hours. */
export const schedulingAvailabilitySchema = z.object(windowFields).strict().refine(windowValid);
/** One explicit common interval for the academy coach and selected active training area. */
export const schedulingAvailabilityPairSchema=z.object({operationId:uuid,coachId:uuid,areaId:uuid,startsAt:instant,endsAt:instant})
  .strict().refine(value=>Date.parse(value.endsAt)>Date.parse(value.startsAt));
/** Versioned window edit keeps resource identity; the SQL workflow preserves every held session's coverage. */
export const schedulingAvailabilityUpdateSchema = z.object({ ...windowFields, expectedVersion: version }).strict().refine(windowValid);
/** Bounded Admin resource directory; never a Student/contact/credential query. */
export const schedulingResourceQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: uuid.optional(), search: z.string().trim().min(1).max(80).optional(), active: z.enum(["true", "false"]).optional() }).strict();
/** Dated Admin window lookup, max42 days and at most one selected resource. */
export const schedulingAvailabilityQuerySchema = z.object({ from: date, to: date, coachId: uuid.optional(), areaId: uuid.optional(),
  cursor: uuid.optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }).strict().refine(value => {
    const days = (Date.parse(value.to) - Date.parse(value.from)) / 86_400_000;
    return days >= 0 && days < 42 && !(value.coachId && value.areaId);
  });
