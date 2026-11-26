import type { Router } from "express";
import { z } from "zod";
import { PERMISSIONS } from "@oak/shared";
import { renewalHistoryQuerySchema, renewalProgressQuerySchema } from "./renewal.schemas.js";

/**
 * Mount Admin assessed module reads, explicit completion/correction and actor-bound recovery.
 * @param router Existing globally no-store/body/quota-protected API router.
 * @returns Nothing; verified transactions commit before JSON is sent.
 * @throws Safe request/session/permission/business errors through middleware. Includes own note-free reads; no private Student notes or renewal activation.
 */
export function registerModuleProgressRoutes(router: Router): void {
  registerModule3Routes(router);
  for(const method of ["get","post"] as const){
    router[method]("/student/training/module-results/:id/choice",(req,res,next)=>{
      void Promise.all([import("../../middleware/require-auth.js"),import("./module-checklist.service.js")]).then(([{requireAuth},service])=>{
        const {id}=z.object({id:z.string().uuid()}).strict().parse(req.params);
        if(method==="post"){
          z.object({}).strict().parse(req.query);
          return requireAuth(PERMISSIONS.TRAINING_SELF,({tx})=>service.chooseOwnModuleNextStep(tx,id,req.body),{activity:"interactive"})(req,res,next);
        }
        const {activity}=renewalProgressQuerySchema.parse(req.query);
        return requireAuth(PERMISSIONS.SELF_READ,({tx})=>service.readOwnModuleNextStep(tx,id),{activity})(req,res,next);
      }).catch(next);
    });
  }
  router.get("/student/training/module-choice-operations/:id",(req,res,next)=>{
    void Promise.all([import("../../middleware/require-auth.js"),import("./module-checklist.service.js")]).then(([{requireAuth},service])=>{
      const {id}=z.object({id:z.string().uuid()}).strict().parse(req.params);
      const {activity}=renewalProgressQuerySchema.parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ,async({tx})=>{
        const receipt=await service.recoverOwnModuleNextStep(tx,id);return receipt ? {found:true,receipt} : {found:false};
      },{activity})(req,res,next);
    }).catch(next);
  });
  router.get("/admin/training/students/:id/module-results",(req,res,next)=>{
    void Promise.all([import("../../middleware/require-auth.js"),import("./module-checklist.service.js")]).then(([{requireAuth},service])=>{
      const {id}=z.object({id:z.string().uuid()}).strict().parse(req.params);
      const query=z.object({limit:z.coerce.number().int().min(1).max(50).default(20),cursor:z.string().uuid().optional(),
        activity:z.enum(["background","interactive"]).default("background")}).strict().parse(req.query);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE,({tx})=>service.readAdminModuleChecklists(tx,id,{limit:query.limit,
        ...(query.cursor ? {cursor:query.cursor} : {})}),{activity:query.activity})(req,res,next);
    }).catch(next);
  });
  router.post("/admin/training/students/:id/module-results",(req,res,next)=>{
    void Promise.all([import("../../middleware/require-auth.js"),import("./module-checklist.service.js")]).then(([{requireAuth},service])=>{
      const {id}=z.object({id:z.string().uuid()}).strict().parse(req.params);
      z.object({}).strict().parse(req.query);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE,({tx})=>service.recordModuleChecklist(tx,id,req.body),{activity:"interactive"})(req,res,next);
    }).catch(next);
  });
  /** Save a separate appointment-bound Module 3 checklist in one verified Admin transaction. */
  router.get("/admin/training/students/:id/module-3-results",(req,res,next)=>{
    void Promise.all([import("../../middleware/require-auth.js"),import("./module-checklist.service.js")]).then(([{requireAuth},service])=>{
      const {id}=z.object({id:z.string().uuid()}).strict().parse(req.params);
      const {activity}=renewalProgressQuerySchema.parse(req.query);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE,({tx})=>service.readAdminModule3Checklist(tx,id),{activity})(req,res,next);
    }).catch(next);
  });
  /** Save a separate appointment-bound Module 3 checklist in one verified Admin transaction. */
  router.post("/admin/training/students/:id/module-3-results",(req,res,next)=>{
    void Promise.all([import("../../middleware/require-auth.js"),import("./module-checklist.service.js")]).then(([{requireAuth},service])=>{
      const {id}=z.object({id:z.string().uuid()}).strict().parse(req.params);
      z.object({}).strict().parse(req.query);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE,({tx})=>service.recordModule3Checklist(tx,id,req.body),{activity:"interactive"})(req,res,next);
    }).catch(next);
  });
  router.get("/admin/training/module-result-operations/:id",(req,res,next)=>{
    void Promise.all([import("../../middleware/require-auth.js"),import("./module-checklist.service.js")]).then(([{requireAuth},service])=>{
      const {id}=z.object({id:z.string().uuid()}).strict().parse(req.params);
      const {activity}=renewalProgressQuerySchema.parse(req.query);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE,async({tx})=>{
        const saved=await service.recoverModuleChecklist(tx,id);return saved ? {found:true,receipt:saved} : {found:false};
      },{activity})(req,res,next);
    }).catch(next);
  });
  router.get("/student/training/module-results", (req,res,next)=>{
    void Promise.all([import("../../middleware/require-auth.js"),import("./module-checklist.service.js")]).then(([{requireAuth},service])=>{
      const query=z.object({limit:z.coerce.number().int().min(1).max(50).default(20),cursor:z.string().uuid().optional(),
        activity:z.enum(["background","interactive"]).default("background")}).strict().parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ,({tx})=>service.readOwnModuleChecklists(tx,{limit:query.limit,
        ...(query.cursor ? {cursor:query.cursor} : {})}),{activity:query.activity})(req,res,next);
    }).catch(next);
  });
  router.get("/student/training/module-results/:id", (req,res,next)=>{
    void Promise.all([import("../../middleware/require-auth.js"),import("./module-checklist.service.js")]).then(([{requireAuth},service])=>{
      const {id}=z.object({id:z.string().uuid()}).strict().parse(req.params);
      const query=z.object({activity:z.enum(["background","interactive"]).default("background")}).strict().parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ,({tx})=>service.readOwnModuleChecklists(tx,{attemptId:id,limit:1}),
        {activity:query.activity})(req,res,next);
    }).catch(next);
  });
  const target = z.object({ id: z.string().uuid() }).strict(); const mutation = target.extend({ module: z.enum(["1", "2"]) });
  const dependencies = () => Promise.all([import("../../middleware/require-auth.js"), import("./module-progress.service.js")]);
  router.get("/admin/training/students", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const query = renewalHistoryQuerySchema.extend({ search: z.string().trim().min(1).max(80).optional() }).parse(req.query);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE, ({ tx }) => service.listModuleStudents(tx, query), { activity: query.activity })(req, res, next);
    }).catch(next);
  });
  router.get("/student/training/progress", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const query = renewalHistoryQuerySchema.parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ, ({ tx }) => service.readOwnModuleProgress(tx, query), { activity: query.activity })(req, res, next);
    }).catch(next);
  });
  router.get("/admin/training/students/:id/progress", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); const query = renewalHistoryQuerySchema.parse(req.query);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE, ({ tx }) => service.readModuleProgress(tx, id, query), { activity: query.activity })(req, res, next);
    }).catch(next);
  });
  for (const [path, action] of [["completion", "COMPLETE"], ["correction", "REVERSE"]] as const) {
    router.post(`/admin/training/students/:id/modules/:module/${path}`, (req, res, next) => {
      void dependencies().then(([{ requireAuth }, service]) => {
        const { id, module } = mutation.parse(req.params); z.object({}).strict().parse(req.query);
        return requireAuth(PERMISSIONS.PACKAGES_MANAGE, ({ tx }) => action==="COMPLETE"
          ? service.replayLegacyModuleCompletion(tx,id,module,req.body) : service.changeModuleProgress(tx, id, module, req.body, action), { activity: "interactive" })(req, res, next);
      }).catch(next);
    });
  }
  router.get("/admin/training/module-operations/:id", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); const { activity } = renewalProgressQuerySchema.parse(req.query);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE, async ({ tx }) => {
        const receipt = await service.recoverModuleOperation(tx, id); return receipt ? { found: true, receipt } : { found: false };
      }, { activity })(req, res, next);
    }).catch(next);
  });
}

function registerModule3Routes(router: Router): void {
  const target = z.object({ id: z.string().uuid() }).strict();
  const adminPath = "/admin/training/students/:id/module-3";
  const dependencies = () => Promise.all([
    import("../../middleware/require-auth.js"), import("./module-3.service.js"),
  ]);
  router.get("/student/training/module-3", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { activity } = renewalProgressQuerySchema.parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ, ({ tx }) => service.readModule3(tx, null), { activity })(req, res, next);
    }).catch(next);
  });
  const applicationPath = "/student/training/belt-evaluation-application";
  const empty = z.object({}).strict();
  router.get(applicationPath, (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      empty.parse(req.query);
      return requireAuth(PERMISSIONS.TRAINING_SELF,
        ({ tx }) => service.ownBeltEvaluationApplication(tx, false), { activity: "background" })(req, res, next);
    }).catch(next);
  });
  router.post(applicationPath, (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      empty.parse(req.query);
      empty.parse(req.body);
      return requireAuth(PERMISSIONS.TRAINING_SELF,
        ({ tx }) => service.ownBeltEvaluationApplication(tx, true), { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  router.get("/admin/training/renewals-due", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./training-admin.service.js")])
      .then(([{ requireAuth }, { readAdminTrainingQueues }]) => {
        const { cursor, limit } = z.object({
          cursor: z.string().uuid().optional(),
          limit: z.coerce.number().int().min(1).max(50).default(20),
        }).strict().parse(req.query);
        return requireAuth(PERMISSIONS.PACKAGES_MANAGE, async ({ tx }) => {
          const page = await readAdminTrainingQueues(tx, cursor ?? null, limit + 1);
          const items = page.items.slice(0, limit);
          return { items, nextCursor: page.items.length > limit ? items.at(-1)?.studentId ?? null : null };
        }, { activity: "background" })(req, res, next);
      }).catch(next);
  });
  router.get("/admin/training/belt-evaluation-applications", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { cursor, limit } = z.object({
        cursor: z.string().uuid().optional(),
        limit: z.coerce.number().int().min(1).max(50).default(20),
      }).strict().parse(req.query);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE,
        ({ tx }) => service.listBeltEvaluationApplications(tx, cursor, limit), { activity: "background" })(req, res, next);
    }).catch(next);
  });
  router.post("/admin/training/belt-evaluation-applications/:id/review", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params);
      empty.parse(req.query);
      z.object({ confirmed: z.literal(true) }).strict().parse(req.body);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE,
        ({ tx }) => service.reviewBeltEvaluationApplication(tx, id), { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  router.get(adminPath, (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params);
      const { activity } = renewalProgressQuerySchema.parse(req.query);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE, ({ tx }) => service.readModule3(tx, id), { activity })(req, res, next);
    }).catch(next);
  });
  for (const action of ["evaluation", "promotion"] as const) {
    router.post(`${adminPath}/${action}`, (req, res, next) => {
      void dependencies().then(([{ requireAuth }, service]) => {
        const { id } = target.parse(req.params);
        z.object({}).strict().parse(req.query);
        return requireAuth(PERMISSIONS.PACKAGES_MANAGE, ({ tx }) => service.writeModule3(tx, id, action, req.body),
          { activity: "interactive" })(req, res, next);
      }).catch(next);
    });
  }
}
