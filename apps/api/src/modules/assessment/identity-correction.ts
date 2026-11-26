import { PERMISSIONS } from "@oak/shared";
import { z } from "zod";
import { ApiError } from "../../middleware/error-handler.js";
import { requireAuth } from "../../middleware/require-auth.js";
import { readAdminToken } from "../auth/admin-auth.controller.js";
import { appendAudit } from "../audit/audit.service.js";
import { registrationSubmitSchema } from "../registration/registration.schemas.js";
import { registrationParamsSchema } from "./assessment.schemas.js";
import { getRegistrationDetail } from "./assessment.service.js";

const identity = registrationSubmitSchema.shape.profile.pick({
  firstName: true, middleName: true, surname: true, gender: true, dateOfBirth: true,
}).strict().transform(value => ({ ...value, middleName: value.middleName || null }));
const correction = z.object({ expected: identity, identity }).strict();

/** Corrects a submitted registration's identity and records the changed field names in the same transaction. */
export const correctRegistrationIdentity = requireAuth(PERMISSIONS.STUDENTS_MANAGE,
  async ({ req, tx, user }) => {
    if (user.role !== "ADMIN") throw new ApiError("FORBIDDEN");
    const { id } = registrationParamsSchema.parse(req.params);
    const { expected, identity: revised } = correction.parse(req.body);
    const [result] = await tx.$queryRaw<{ outcome: string }[]>`
      SELECT public.oak_correct_registration_identity(
        ${id}::uuid, ${JSON.stringify(expected)}::jsonb, ${JSON.stringify(revised)}::jsonb
      ) AS outcome
    `;
    if (result?.outcome === "NOT_FOUND") throw new ApiError("FORBIDDEN");
    if (result?.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
    if (result?.outcome === "CONFLICT") throw new ApiError("REGISTRATION_CONFLICT");
    if (result?.outcome === "UPDATED") {
      await appendAudit(tx, {
        userId: user.id, action: "REGISTRATION_IDENTITY_CORRECTED",
        targetEntity: "RegistrationApplication", targetId: id,
        payload: { fields: Object.keys(revised).filter(key =>
          revised[key as keyof typeof revised] !== expected[key as keyof typeof expected]) },
      });
    } else if (result?.outcome !== "UNCHANGED") {
      throw new ApiError("INTERNAL_ERROR");
    }
    return getRegistrationDetail(tx, id);
  }, { activity: "interactive", readToken: readAdminToken });
