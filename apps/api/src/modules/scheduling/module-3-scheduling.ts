import { Prisma } from "@prisma/client";
import type { Router } from "express";
import { z } from "zod";
import { PERMISSIONS } from "@oak/shared";
import { ApiError, SessionContextError } from "../../middleware/error-handler.js";

const uuid = z.string().uuid();
const instant = z.string().datetime({ precision: 3 }).refine(value => Number.isFinite(Date.parse(value)));
const version = z.number().int().min(1).max(2_147_483_647);
const range = z.object({ from: instant, to: instant, limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: uuid.optional(), activity: z.enum(["background", "interactive"]).default("background") }).strict()
  .refine(row => Date.parse(row.to)>Date.parse(row.from) && Date.parse(row.to)-Date.parse(row.from)<=42*86_400_000);
const candidates = z.object({ cursor: uuid.optional(), limit: z.coerce.number().int().min(1).max(50).default(20),
  activity: z.enum(["background", "interactive"]).default("background") }).strict();
const fields = { startsAt: instant, endsAt: instant, ageBandId: uuid, areaId: uuid, capacity: z.number().int().min(3).max(10),
  applicationIds: z.array(uuid).max(10).refine(ids => new Set(ids).size===ids.length), reason: z.string().trim().min(1).max(300).optional(), confirmed: z.literal(true).optional() };
const save = z.object({ operationId: uuid, expectedVersion: version.optional(), ...fields }).strict()
  .refine(row => Date.parse(row.endsAt)>Date.parse(row.startsAt) && (Date.parse(row.endsAt)-Date.parse(row.startsAt))%60_000===0);
const cancel = z.object({ operationId: uuid, expectedVersion: version, reason: z.string().trim().min(1).max(300), confirmed: z.literal(true) }).strict();
const member = z.object({ applicationId: uuid, studentId: uuid }).strict();
const namedMember = member.extend({ studentName: z.string().min(1).max(120) });
const booking = z.object({ id: uuid, version, status: z.enum(["DRAFT","PUBLISHED","CANCELLED"]), startsAt: instant, endsAt: instant,
  coachId: uuid, areaId: uuid, ageBandId: uuid, capacity: z.number().int().min(3).max(10), coachName: z.string().min(1).max(120),
  areaName: z.string().min(1).max(120), cancellationReason: z.string().nullable(), membership: z.enum(["ACTIVE","RELEASED"]).nullable(), roster: z.array(namedMember).max(10).nullable() }).strict();
const page = z.object({ studentId: uuid.nullable(), items: z.array(booking).max(50), nextCursor: uuid.nullable() }).strict();
const eventSnapshot = z.object({ startsAt: instant, endsAt: instant, coachName: z.string().min(1).max(120), areaName: z.string().min(1).max(120),
  status: z.enum(["PUBLISHED","CANCELLED"]), version }).strict();
const eventPage = z.object({ studentId: uuid, items: z.array(z.object({ id: uuid, sessionId: uuid, kind: z.enum(["Assigned","Changed","Removed","Cancelled"]),
  before: eventSnapshot.nullable(), after: eventSnapshot, reason: z.string().min(1).max(300).nullable(), createdAt: instant }).strict()).max(50), nextCursor: uuid.nullable() }).strict();

function databaseFailure(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code==="P2010") {
    const code = String(error.meta?.["code"]);
    if (code==="42501") throw new ApiError("FORBIDDEN");
    if (code==="28000") throw new SessionContextError();
    if (code==="23P01") throw new ApiError("SCHEDULE_ASSESSMENT_CONFLICT");
    if (["23505","23514","40001","40P01","55P03"].includes(code)) throw new ApiError("SCHEDULE_CONFLICT");
  }
  throw error;
}
function outcome(value: unknown): Record<string, unknown> {
  const result = z.object({ outcome: z.string(), receipt: z.unknown().optional(), page: z.unknown().optional() }).strict().parse(value);
  const errors = { INVALID: "VALIDATION_ERROR", CONFLICT: "SCHEDULE_CONFLICT", CAPACITY: "SCHEDULE_CAPACITY_FULL",
    INELIGIBLE: "SCHEDULE_INELIGIBLE", OVERLAP: "SCHEDULE_ASSESSMENT_CONFLICT" } as const;
  if (result.outcome!=="OK") throw new ApiError(errors[result.outcome as keyof typeof errors] ?? "INTERNAL_ERROR");
  return result;
}

/** Read bounded Admin/own evaluation bookings with no peer roster data in Student results. */
export async function readModule3Schedule(tx: Prisma.TransactionClient, own: boolean, input: unknown, studentId?: string) {
  const query = range.parse(input);
  try {
    const [row] = await tx.$queryRaw<Array<{ result: unknown }>>`SELECT public.oak_module_3_schedule_read(${own},${new Date(query.from)},${new Date(query.to)},${query.cursor??null}::uuid,${query.limit}::integer,NULL) AS result`;
    const parsed = page.safeParse(outcome(row?.result).page);
    if (!parsed.success || parsed.data.items.length>query.limit || (own && (parsed.data.studentId!==studentId || parsed.data.items.some(item => item.roster!==null || item.membership===null))) ||
      (!own && (parsed.data.studentId!==null || parsed.data.items.some(item => item.roster===null || item.membership!==null)))) throw new ApiError("INTERNAL_ERROR");
    return parsed.data;
  } catch (error) { return databaseFailure(error); }
}

/** Read immutable own evaluation notices; cursor anchors are checked against the same Student by SQL. */
export async function readModule3ScheduleEvents(tx: Prisma.TransactionClient, studentId: string, input: unknown) {
  const query = candidates.parse(input);
  try {
    const [row] = await tx.$queryRaw<Array<{result: unknown}>>`SELECT public.oak_module_3_schedule_events(${query.cursor??null}::uuid,${query.limit}::integer) AS result`;
    const parsed = eventPage.safeParse(outcome(row?.result).page);
    if (!parsed.success || parsed.data.studentId!==studentId || parsed.data.items.length>query.limit) throw new ApiError("INTERNAL_ERROR");
    return parsed.data;
  } catch (error) { return databaseFailure(error); }
}

/** Validate and execute one replayable Admin booking action in its authenticated transaction. */
export async function writeModule3Schedule(tx: Prisma.TransactionClient, target: string | null, action: "SAVE"|"PUBLISH"|"CANCEL", input: unknown) {
  const parsed = action==="CANCEL" ? cancel.parse(input) : save.parse(input);
  const { operationId, expectedVersion, ...payload } = parsed;
  if ((target!==null && expectedVersion===undefined) || (target===null && expectedVersion!==undefined) ||
    (action==="PUBLISH" && payload.confirmed!==true)) throw new ApiError("VALIDATION_ERROR");
  try {
    const [row] = await tx.$queryRaw<Array<{ result: unknown }>>`SELECT public.oak_module_3_schedule_write(${operationId}::uuid,${target}::uuid,${expectedVersion??0}::integer,${action},${JSON.stringify(payload)}::jsonb) AS result`;
    const receipt = z.object({ operationId: uuid, sessionId: uuid, version, status: z.enum(["DRAFT","PUBLISHED","CANCELLED"]),
      startsAt: z.string().datetime({ offset: true }), endsAt: z.string().datetime({ offset: true }), capacity: z.number().int().min(3).max(10), roster: z.array(member).max(10) }).strict().safeParse(outcome(row?.result).receipt);
    if (!receipt.success || receipt.data.operationId!==operationId || (target!==null && receipt.data.sessionId!==target)) throw new ApiError("INTERNAL_ERROR");
    return receipt.data;
  } catch (error) { return databaseFailure(error); }
}

/** Mount permission-protected Module 3 booking APIs; runtime data access remains function-scoped. */
export function registerModule3SchedulingRoutes(router: Router): void {
  router.get("/student/module-3/schedule/changes",(req,res,next) => {
    void import("../../middleware/require-auth.js").then(({requireAuth}) => {
      const query=candidates.parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ,({tx,user}) => readModule3ScheduleEvents(tx,user.id,query),{activity:query.activity})(req,res,next);
    }).catch(next);
  });
  for (const own of [true,false]) router.get(own ? "/student/module-3/schedule" : "/admin/schedule/module-3/sessions", (req,res,next) => {
    void import("../../middleware/require-auth.js").then(({requireAuth}) => {
      const query = range.parse(req.query);
      return requireAuth(own ? PERMISSIONS.SELF_READ : PERMISSIONS.SCHEDULES_MANAGE,
        ({tx,user}) => readModule3Schedule(tx,own,query,user.id),{activity:query.activity})(req,res,next);
    }).catch(next);
  });
  router.get("/admin/schedule/module-3/candidates",(req,res,next) => {
    void import("../../middleware/require-auth.js").then(({requireAuth}) => {
      const query = candidates.parse(req.query);
      return requireAuth(PERMISSIONS.SCHEDULES_MANAGE,async ({tx}) => {
        try {
          const rows = await tx.$queryRaw<Array<{applicationId:string;studentId:string;studentName:string;reviewedAt:Date}>>`
            SELECT * FROM public.oak_module_3_schedule_candidates(${query.cursor??null}::uuid,${query.limit+1}::integer)`;
          return {items:rows.slice(0,query.limit),nextCursor:rows.length>query.limit ? rows[query.limit-1]!.applicationId : null};
        } catch(error) { return databaseFailure(error); }
      },{activity:query.activity})(req,res,next);
    }).catch(next);
  });
  for (const action of ["SAVE","PUBLISH","CANCEL"] as const) {
    const path = `/admin/schedule/module-3/sessions/:id/${action.toLowerCase()}`;
    router.post(path,(req,res,next) => {
      void import("../../middleware/require-auth.js").then(({requireAuth}) => {
        const {id}=z.object({id:uuid}).strict().parse(req.params); z.object({}).strict().parse(req.query);
        return requireAuth(PERMISSIONS.SCHEDULES_MANAGE,({tx}) => writeModule3Schedule(tx,id,action,req.body),{activity:"interactive"})(req,res,next);
      }).catch(next);
    });
  }
  router.post("/admin/schedule/module-3/sessions",(req,res,next) => {
    void import("../../middleware/require-auth.js").then(({requireAuth}) => {
      z.object({}).strict().parse(req.query);
      return requireAuth(PERMISSIONS.SCHEDULES_MANAGE,({tx}) => writeModule3Schedule(tx,null,"SAVE",req.body),{activity:"interactive"})(req,res,next);
    }).catch(next);
  });
}
