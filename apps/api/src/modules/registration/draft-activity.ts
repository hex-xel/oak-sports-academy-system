import type { RequestHandler } from "express";
import { ApiError } from "../../middleware/error-handler.js";
import { withRegistration } from "./capability.js";
import { readRegistrationToken, validateRegistrationBoundary } from "./registration.controller.js";

/** Renews the caller's draft activity window under its existing registration proof. */
export const touchRegistrationDraft: RequestHandler = (req, res, next) => {
  void (async () => {
    validateRegistrationBoundary(req);
    const token = readRegistrationToken(req);
    await withRegistration(token, false, async tx => {
      const [row] = await tx.$queryRaw<{ updated: boolean }[]>`
        SELECT public.oak_touch_registration_draft() AS updated
      `;
      if (!row?.updated) throw new ApiError("REGISTRATION_EXPIRED");
    });
    res.status(200).json({ recorded: true });
  })().catch(next);
};
