import {registerStudentValidIdRoutes} from "./student-valid-id.js";
import type { Prisma } from "@prisma/client";
import type { RequestHandler, Router } from "express";
import { z } from "zod";
import { manilaCalendar, PERMISSIONS, type RegistrationGuardian, type StudentProfileSnapshot, type StudentBeltRecord } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";
import { profileContactSchema, registrationQuerySchema } from "../registration/registration.schemas.js";
import { registerStudentProfilePhotoRoute } from "./student-profile-photo.js";
import { registerProfilePhotoReplacementRoutes } from "./profile-photo-replacement.routes.js";
import type { RegistrationStorage } from "../documents/storage.js";

const profileSelect = {
  id: true, firstName: true, middleName: true, surname: true, gender: true, dateOfBirth: true,
  mobile: true, houseAndLot: true, barangay: true, municipality: true, province: true,
  guardianName: true, guardianRelationship: true, guardianOccupation: true, guardianContact: true,
} satisfies Prisma.StudentProfileSelect;

type ProfileRow = Prisma.StudentProfileGetPayload<{ select: typeof profileSelect }>;
const editSchema = z.object({ expectedStudentId: z.string().uuid(), contact: profileContactSchema }).strict();

function snapshot(studentId: string, row: ProfileRow, today: string): StudentProfileSnapshot {
  const dateOfBirth = row.dateOfBirth.toISOString().slice(0, 10);
  const age = Number(today.slice(0, 4)) - Number(dateOfBirth.slice(0, 4)) -
    Number(today.slice(5) < dateOfBirth.slice(5));
  const { guardianName, guardianRelationship, guardianOccupation, guardianContact } = row;
  const guardian: RegistrationGuardian | undefined = age < 18 && guardianName && guardianOccupation && guardianContact &&
    (guardianRelationship === "parent" || guardianRelationship === "aunt-uncle" ||
      guardianRelationship === "sibling" || guardianRelationship === "other")
    ? { name: guardianName, relationship: guardianRelationship, occupation: guardianOccupation, contact: guardianContact }
    : undefined;
  return { studentId, profile: {
    firstName: row.firstName, middleName: row.middleName, surname: row.surname, gender: row.gender,
    dateOfBirth, age, mobile: row.mobile, houseAndLot: row.houseAndLot, barangay: row.barangay,
    municipality: row.municipality, province: row.province, guardian,
  } };
}

/**
 * Register own profile contact, recorded belt history and protected photo read/replacement routes.
 * @param router Express router that applies the shared no-store and error handling.
 * @param photoStorage Optional trusted private test adapter; production storage is configured lazily.
 * @returns Nothing. PATCH commits the validated contact values in the authenticated transaction.
 * @throws Request-time validation, authorization and database errors via the shared handler.
 */
export function registerStudentProfileRoutes(router: Router, photoStorage?: RegistrationStorage): void {
  registerStudentProfilePhotoRoute(router, photoStorage);
  registerStudentValidIdRoutes(router, photoStorage);
  registerProfilePhotoReplacementRoutes(router, photoStorage);
  router.get("/student/profile/belts", (req,res,next)=>{
    void import("../../middleware/require-auth.js").then(({requireAuth})=>
      requireAuth(PERMISSIONS.SELF_READ,async({tx,user})=>{
        if(user.role!=="STUDENT") throw new ApiError("FORBIDDEN");
        registrationQuerySchema.parse(req.query);
        const [row]=await tx.$queryRaw<Array<{record:StudentBeltRecord}>>`SELECT public.oak_belt_record(NULL::uuid) AS record`;
        if(!row?.record) throw new ApiError("INTERNAL_ERROR");
        // PostgreSQL JSON timestamps include a UTC offset; the mobile contract uses canonical Z instants.
        const record=row.record;
        return {studentId:record.studentId,currentBelt:record.currentBelt,
          initialWhiteBelt:record.initialWhiteBelt ? {id:record.initialWhiteBelt.id,awardedAt:new Date(record.initialWhiteBelt.awardedAt).toISOString()} : null,
          promotion:record.promotion ? {id:record.promotion.id,toBelt:record.promotion.toBelt,promotedAt:new Date(record.promotion.promotedAt).toISOString()} : null} satisfies StudentBeltRecord;
      },{activity:"background"})(req,res,next),
    ).catch(next);
  });
  function route(edit: boolean): RequestHandler {
    return (req, res, next) => {
      void import("../../middleware/require-auth.js").then(({ requireAuth }) =>
        requireAuth<StudentProfileSnapshot>(edit ? PERMISSIONS.SELF_PROFILE_EDIT : PERMISSIONS.SELF_READ,
          async ({ tx, user, req: request }) => {
            if (user.role !== "STUDENT") throw new ApiError("FORBIDDEN");
            registrationQuerySchema.parse(request.query);
            const application = { currentUserId: user.id, stage: "SUBMITTED" } as const;
            const row = await tx.studentProfile.findFirst({ where: { application }, select: profileSelect });
            if (!row) {
              if (edit) throw new ApiError("FORBIDDEN");
              return { studentId: user.id, profile: null };
            }
            const today = manilaCalendar().date;
            const current = snapshot(user.id, row, today);
            if (!edit) return current;
            const input = editSchema.parse(request.body);
            // A stale device draft must never write through a different account's token.
            if (input.expectedStudentId !== user.id) throw new ApiError("FORBIDDEN");
            const { guardian, ...contact } = input.contact;
            if (!current.profile || (current.profile.age < 18) !== Boolean(guardian)) {
              throw new ApiError("VALIDATION_ERROR");
            }
            const updated = await tx.studentProfile.update({
              where: { id: row.id, application },
              data: { ...contact, ...(guardian && {
                guardianName: guardian.name, guardianRelationship: guardian.relationship,
                guardianOccupation: guardian.occupation, guardianContact: guardian.contact,
              }) },
              select: profileSelect,
            });
            return snapshot(user.id, updated, today);
          }, { activity: edit ? "interactive" : "background" })(req, res, next),
      ).catch(next);
    };
  }
  router.get("/student/profile", route(false));
  router.patch("/student/profile", route(true));
}
