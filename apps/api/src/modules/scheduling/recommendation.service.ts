import { Prisma } from "@prisma/client";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import type { WeeklyScheduleRecommendation } from "@oak/shared";
import { ApiError, SessionContextError } from "../../middleware/error-handler.js";
import { schedulingRecommendationSchema } from "./scheduling.schemas.js";
import { recommendIntervals } from "./recommendation.js";
const uuid = z.string().uuid().transform(value => value.toLowerCase());
const instant = z.string().datetime({ precision: 3 }).refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const slot = z.object({ id: uuid, version: z.number().int().min(1).max(2_147_483_647), fixed: z.boolean(), weight: z.literal(2),
  startsAt: instant, endsAt: instant, trainingKind: z.enum(["module-1-group", "experienced-group"]), program: z.enum(["kyorugi", "poomsae", "mixed"]).nullable(),
  coachName: z.string().trim().min(1).max(120), areaName: z.string().trim().min(1).max(120) }).strict().refine(value => value.endsAt > value.startsAt &&
    (value.trainingKind === "module-1-group" ? value.program === null : value.program !== null));
const inputs = z.object({ studentId: uuid, weekStart: z.string(), targetCount: z.union([z.literal(2), z.literal(3)]), retrievedAt: instant, slots: z.array(slot).max(5000) }).strict();

/**
 * Read verified Admin-only recommendation inputs and solve an exact weekly set without reserving it.
 * @param tx Current authenticated restricted transaction. @param input Student UUID and Monday Manila week only.
 * @returns Bounded public class/version suggestions including fixed assignments, DB retrieval time and core-only timing.
 * @throws Safe auth/validation/eligibility/conflict/NO_FEASIBLE errors or caller-handled database failure.
 * @remarks SELECT-only business path; no audit/event/receipt/entitlement writes, locks or automatic assignment.
 * New assignments must use existing manually reviewed mutation endpoints and revalidate all rules.
 */
export async function recommendWeeklySchedule(tx: Prisma.TransactionClient, input: unknown): Promise<WeeklyScheduleRecommendation> {
  const identity = await tx.$queryRaw<Array<{ role: string }>>`SELECT role FROM public.users WHERE id=public.oak_current_user_id()`;
  if (!identity[0]) throw new SessionContextError(); if (identity[0].role !== "ADMIN") throw new ApiError("FORBIDDEN");
  const value = schedulingRecommendationSchema.parse(input);
  let rows: Array<{ outcome: string; details: unknown }>;
  try { rows = await tx.$queryRaw<Array<{ outcome: string; details: unknown }>>`SELECT * FROM public.oak_schedule_recommendation_inputs(${value.studentId}::uuid,${value.weekStart}::date)`; }
  catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010") {
      if (error.meta?.["code"] === "28000") throw new SessionContextError();
      if (error.meta?.["code"] === "42501") throw new ApiError("FORBIDDEN");
    }
    throw error;
  }
  const row = rows[0]; if (rows.length !== 1 || !row) throw new ApiError("INTERNAL_ERROR");
  if (row.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
  if (row.outcome === "INELIGIBLE") throw new ApiError("SCHEDULE_INELIGIBLE");
  if (row.outcome === "CONFLICT" || row.outcome === "LIMIT") throw new ApiError("SCHEDULE_CONFLICT");
  if (row.outcome === "NO_FEASIBLE") throw new ApiError("NO_FEASIBLE_SCHEDULE");
  if (row.outcome !== "OK") throw new ApiError("INTERNAL_ERROR");
  const parsed = inputs.safeParse(row.details);
  if (!parsed.success || parsed.data.studentId !== value.studentId || parsed.data.weekStart !== value.weekStart) throw new ApiError("INTERNAL_ERROR");
  const data = parsed.data; const started = performance.now();
  let solution: ReturnType<typeof recommendIntervals>;
  try { solution = recommendIntervals(data.slots, data.targetCount); } catch { throw new ApiError("INTERNAL_ERROR"); }
  const computationMilliseconds = Number((performance.now() - started).toFixed(3));
  if (!solution) throw new ApiError("NO_FEASIBLE_SCHEDULE");
  const classes = new Map(data.slots.map(row => [row.id, row]));
  return { studentId: data.studentId, weekStart: data.weekStart, targetCount: data.targetCount, retrievedAt: data.retrievedAt,
    totalScore: solution.totalScore, computationMilliseconds, selections: solution.selections.map(pick => {
      const current = classes.get(pick.sessionId)!;
      return { ...pick, startsAt: current.startsAt, endsAt: current.endsAt, trainingKind: current.trainingKind,
        program: current.program, coachName: current.coachName, areaName: current.areaName };
    }) };
}
