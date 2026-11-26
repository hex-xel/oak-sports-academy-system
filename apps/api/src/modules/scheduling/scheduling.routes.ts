import type { Router } from "express";
import { z } from "zod";
import { PERMISSIONS, type StudentSchedulePage, type ScheduleChangePage, type SchedulingDraftReceipt, type SchedulingChangeReceipt } from "@oak/shared";
import { trainingSessionUpdateSchema, schedulingEligibleQuerySchema } from "./scheduling.schemas.js";
import { registerModule3SchedulingRoutes } from "./module-3-scheduling.js";

/**
 * Register own reads and Admin planning/change/cancellation/read-only recommendation handlers on a secured API router.
 * @param router Router beneath global no-store, quota, bounded JSON and safe error middleware.
 * @returns Nothing; responses are sent by requireAuth only after successful transaction commit.
 * @throws Request failures propagate to safe middleware; registration performs no database work.
 * @remarks Mounted in createApp for T011; configuration and reads remain independently Admin-checked.
 * Mutation activity is server-selected; candidate previews default to nonrenewing background reads.
 */
export function registerSchedulingRoutes(router: Router): void {
  registerModule3SchedulingRoutes(router);
  for (const path of ["/student/schedule", "/student/schedule/changes"] as const) {
    router.get(path, (req, res, next) => {
      void Promise.all([import("../../middleware/require-auth.js"), import("./student-schedule.service.js")]).then(([{ requireAuth }, service]) => {
        const { activity = "background" } = z.object({ activity: z.enum(["background", "interactive"]).optional() }).passthrough().parse(req.query);
        return requireAuth<StudentSchedulePage | ScheduleChangePage>(PERMISSIONS.SELF_READ, async ({ tx }) => path.endsWith("/changes") ? await service.listOwnScheduleChanges(tx, req.query) : await service.listOwnSchedule(tx, req.query), { activity })(req, res, next);
      }).catch(next);
    });
  }
  const empty = z.object({}).strict(); const target = z.object({ id: z.string().uuid() }).strict();
  const preview = schedulingEligibleQuerySchema.extend({
    activity: z.enum(["background", "interactive"]).default("background"),
  });
  const dependencies = () => Promise.all([import("../../middleware/require-auth.js"), import("./scheduling.service.js")]);
  router.post("/admin/schedule/recommendations", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./recommendation.service.js")]).then(([{ requireAuth }, service]) => {
      empty.parse(req.query);
      return requireAuth(PERMISSIONS.SCHEDULES_MANAGE, ({ tx }) => service.recommendWeeklySchedule(tx, req.body), { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  const activityQuery = z.object({ activity: z.enum(["background", "interactive"]).default("background") }).strict();
  router.get("/admin/schedule/workspace", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./scheduling-admin.service.js")]).then(([{ requireAuth }, service]) => {
      const { activity = "background", ...input } = req.query; const parsed = activityQuery.parse({ activity });
      return requireAuth(PERMISSIONS.SCHEDULES_MANAGE, ({ tx }) => service.getAdminSchedulingWorkspace(tx, input), parsed)(req, res, next);
    }).catch(next);
  });
  router.get("/admin/schedule/sessions", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./scheduling-admin.service.js")]).then(([{ requireAuth }, service]) => {
      const { activity = "background", ...input } = req.query; const parsed = activityQuery.parse({ activity });
      return requireAuth(PERMISSIONS.SCHEDULES_MANAGE, ({ tx }) => service.listAdminTrainingSessions(tx, input), parsed)(req, res, next);
    }).catch(next);
  });
  router.get("/admin/schedule/sessions/:id", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./scheduling-admin.service.js")]).then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); const parsed = activityQuery.parse(req.query);
      return requireAuth(PERMISSIONS.SCHEDULES_MANAGE, ({ tx }) => service.getAdminTrainingSession(tx, id), parsed)(req, res, next);
    }).catch(next);
  });
  router.get("/admin/schedule/operations/:id", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./scheduling-admin.service.js")]).then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); empty.parse(req.query);
      return requireAuth(PERMISSIONS.SCHEDULES_MANAGE, ({ tx }) => service.getSchedulingOperation(tx, id))(req, res, next);
    }).catch(next);
  });
  router.get("/admin/schedule/config", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./configuration.service.js"), import("./scheduling.service.js")])
      .then(([{ requireAuth }, service, scheduling]) => {
        const { kind, activity = "background", ...input } = req.query;
        const which = z.enum(["coach", "area", "availability", "bands"]).parse(kind); const options = activityQuery.parse({ activity });
        return requireAuth(PERMISSIONS.SCHEDULES_MANAGE, async ({ tx }) => {
          if (which === "bands") { empty.parse(input); return { items: await scheduling.listSchedulingBands(tx), nextCursor: null }; }
          return which === "availability" ? service.listSchedulingAvailability(tx, input) : service.listSchedulingResources(tx, which, input);
        }, options)(req, res, next);
      }).catch(next);
  });
  router.post("/admin/schedule/config/initialize", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      empty.parse(req.query); const input = z.object({ operationId: z.string().uuid() }).strict().parse(req.body);
      return requireAuth(PERMISSIONS.SCHEDULES_MANAGE, ({ tx }) => service.initializeSchedulingBands(tx, input.operationId), { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  router.post("/admin/schedule/availability-pair-edit",(req,res,next)=>{
    void Promise.all([import("../../middleware/require-auth.js"),import("./configuration.service.js")]).then(([{requireAuth},service])=>{
      empty.parse(req.query);return requireAuth(PERMISSIONS.SCHEDULES_MANAGE,({tx})=>service.updateSchedulingAvailabilityPair(tx,req.body),{activity:"interactive"})(req,res,next);
    }).catch(next);
  });
  router.post("/admin/schedule/availability-pair",(req,res,next)=>{
    void Promise.all([import("../../middleware/require-auth.js"),import("./configuration.service.js")]).then(([{requireAuth},service])=>{
      empty.parse(req.query);
      return requireAuth(PERMISSIONS.SCHEDULES_MANAGE,({tx})=>service.createSchedulingAvailabilityPair(tx,req.body),{activity:"interactive"})(req,res,next);
    }).catch(next);
  });
  for (const [path, kind] of [["coaches", "coach"], ["areas", "area"], ["availability", "availability"]] as const) {
    router.post(`/admin/schedule/${path}`, (req, res, next) => {
      void Promise.all([import("../../middleware/require-auth.js"), import("./configuration.service.js")]).then(([{ requireAuth }, service]) => {
        empty.parse(req.query);
        return requireAuth(PERMISSIONS.SCHEDULES_MANAGE, ({ tx }) => kind === "availability" ? service.createSchedulingAvailability(tx, req.body)
          : service.createSchedulingResource(tx, kind, req.body), { activity: "interactive" })(req, res, next);
      }).catch(next);
    });
    router.patch(`/admin/schedule/${path}/:id`, (req, res, next) => {
      void Promise.all([import("../../middleware/require-auth.js"), import("./configuration.service.js")]).then(([{ requireAuth }, service]) => {
        empty.parse(req.query); const { id } = target.parse(req.params);
        return requireAuth(PERMISSIONS.SCHEDULES_MANAGE, ({ tx }) => kind === "availability" ? service.updateSchedulingAvailability(tx, id, req.body)
          : service.updateSchedulingResource(tx, kind, id, req.body), { activity: "interactive" })(req, res, next);
      }).catch(next);
    });
  }
  router.post("/admin/schedule/sessions", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      empty.parse(req.query);
      return requireAuth(PERMISSIONS.SCHEDULES_MANAGE, ({ tx }) => service.createTrainingDraft(tx, req.body), { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  router.patch("/admin/schedule/sessions/:id", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); empty.parse(req.query);
      return requireAuth<SchedulingDraftReceipt | SchedulingChangeReceipt>(PERMISSIONS.SCHEDULES_MANAGE, ({ tx }) => {
        const input = trainingSessionUpdateSchema.parse(req.body);
        return input.confirmed !== undefined || input.reason !== undefined ? service.reviseTrainingSession(tx, id, input) : service.replaceTrainingDraft(tx, id, input);
      }, { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  router.post("/admin/schedule/sessions/:id/publish", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); empty.parse(req.query);
      return requireAuth(PERMISSIONS.SCHEDULES_MANAGE, ({ tx }) => service.publishTrainingSession(tx, id, req.body), { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  router.post("/admin/schedule/sessions/:id/cancel", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); empty.parse(req.query);
      return requireAuth(PERMISSIONS.SCHEDULES_MANAGE, ({ tx }) => service.cancelTrainingSession(tx, id, req.body), { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  router.get("/admin/schedule/eligible-students", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { activity, ...input } = preview.parse(req.query);
      return requireAuth(PERMISSIONS.SCHEDULES_MANAGE, ({ tx }) => service.listSchedulingCandidates(tx, input), { activity })(req, res, next);
    }).catch(next);
  });
}
