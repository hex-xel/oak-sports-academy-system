import type { Router } from "express";
import { z } from "zod";
import { PERMISSIONS } from "@oak/shared";
import { attendanceDetailQuerySchema } from "./attendance.schemas.js";

/**
 * Mount bounded Admin attendance actions and session-derived own Student read projections.
 * @param router Router beneath global no-store, bounded JSON, quotas and safe-error middleware.
 * @returns Nothing; requireAuth sends curated JSON only after its verified transaction commits.
 * @throws Request failures propagate to safe middleware; mounting performs no database I/O.
 * @remarks ATTENDANCE_MANAGE and independent SQL Admin checks both apply. Background reads
 * do not renew idle expiry; successful explicit refresh/mark does. Medical review is Admin-only; credit redemption remains closed.
 */
export function registerAttendanceRoutes(router: Router): void {
  router.get("/student/attendance/notifications", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./attendance-notifications.js")]).then(([{ requireAuth }, service]) => {
      const query = service.attendanceNotificationsQuery.parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ, ({ tx }) => service.listAttendanceNotifications(tx, query),
        { activity: query.activity })(req, res, next);
    }).catch(next);
  });
  const activity = z.object({ activity: z.enum(["background", "interactive"]).default("background") }).passthrough();
  router.get("/admin/attendance/sessions", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./attendance.service.js")]).then(([{ requireAuth }, service]) => {
      const parsed = activity.parse(req.query);
      return requireAuth(PERMISSIONS.ATTENDANCE_MANAGE, ({ tx }) => service.listAdminAttendanceSessions(tx, req.query), { activity: parsed.activity })(req, res, next);
    }).catch(next);
  });
  router.get("/admin/attendance/sessions/:id", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./attendance.service.js")]).then(([{ requireAuth }, service]) => {
      const { id } = z.object({ id: z.string().uuid() }).strict().parse(req.params);
      const parsed = attendanceDetailQuerySchema.parse(req.query);
      return requireAuth(PERMISSIONS.ATTENDANCE_MANAGE, ({ tx }) => service.getAdminAttendanceSession(tx, id), { activity: parsed.activity })(req, res, next);
    }).catch(next);
  });
  const target = z.object({ id: z.string().uuid() }).strict(); const empty = z.object({}).strict();
  router.post("/admin/attendance/sessions/:id/marks", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./attendance.service.js")]).then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); empty.parse(req.query);
      return requireAuth(PERMISSIONS.ATTENDANCE_MANAGE, ({ tx }) => service.markAttendance(tx, id, req.body), { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  router.get("/admin/attendance/operations/:id", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./attendance.service.js")]).then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); empty.parse(req.query);
      return requireAuth(PERMISSIONS.ATTENDANCE_MANAGE, ({ tx }) => service.getAttendanceOperation(tx, id), { activity: "background" })(req, res, next);
    }).catch(next);
  });
  router.get("/student/attendance", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./student-attendance.service.js")]).then(([{ requireAuth }, service]) => {
      const parsed = activity.parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ, ({ tx }) => service.listOwnAttendance(tx, req.query), { activity: parsed.activity })(req, res, next);
    }).catch(next);
  });
  router.get("/student/attendance/summary", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./student-attendance.service.js")]).then(([{ requireAuth }, service]) => {
      const parsed = activity.parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ, ({ tx }) => service.getOwnAttendanceSummary(tx, req.query), { activity: parsed.activity })(req, res, next);
    }).catch(next);
  });
  router.get("/student/attendance/requests/:id", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./student-attendance.service.js")]).then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); const parsed = activity.parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ, ({ tx }) => service.getOwnAbsenceRequest(tx, id, req.query), { activity: parsed.activity })(req, res, next);
    }).catch(next);
  });
  router.post("/student/attendance/:id/explanations", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./absence-explanation.service.js")]).then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); empty.parse(req.query);
      return requireAuth(PERMISSIONS.TRAINING_SELF, ({ tx }) => service.submitAbsenceExplanation(tx, id, req.body), { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  router.get("/student/attendance/operations/:id", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./absence-explanation.service.js")]).then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); empty.parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ, ({ tx }) => service.getAbsenceSubmissionOperation(tx, id), { activity: "background" })(req, res, next);
    }).catch(next);
  });
  router.get("/admin/attendance/reasons", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./absence-review.service.js")]).then(([{ requireAuth }, service]) => {
      const parsed = activity.parse(req.query);
      return requireAuth(PERMISSIONS.ATTENDANCE_MANAGE, ({ tx }) => service.listAbsenceReviews(tx, req.query), { activity: parsed.activity })(req, res, next);
    }).catch(next);
  });
  router.get("/admin/attendance/reasons/:id", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./absence-review.service.js")]).then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); const parsed = activity.parse(req.query);
      return requireAuth(PERMISSIONS.ATTENDANCE_MANAGE, ({ tx }) => service.getAbsenceReview(tx, id, req.query), { activity: parsed.activity })(req, res, next);
    }).catch(next);
  });
  router.post("/admin/attendance/reasons/:id/decision", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./absence-review.service.js")]).then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); empty.parse(req.query);
      return requireAuth(PERMISSIONS.ATTENDANCE_MANAGE, ({ tx }) => service.decideAbsenceReview(tx, id, req.body), { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  router.get("/admin/attendance/reason-operations/:id", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./absence-review.service.js")]).then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); empty.parse(req.query);
      return requireAuth(PERMISSIONS.ATTENDANCE_MANAGE, ({ tx }) => service.getAbsenceDecisionOperation(tx, id), { activity: "background" })(req, res, next);
    }).catch(next);
  });
}
