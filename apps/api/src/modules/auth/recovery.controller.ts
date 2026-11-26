import { createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { z } from "zod";
import { parseRegistrationEnv } from "../../config/registration-env.js";
import { createAssessmentEmailSender } from "../../lib/email.js";
import { prisma } from "../../lib/prisma.js";
import { ApiError } from "../../middleware/error-handler.js";
import { registrationPasswordSchema } from "../registration/registration.schemas.js";
import { loginEmailSchema, validateMobileClient } from "./auth.schemas.js";
import { hashPassword, verifyPassword } from "./password.service.js";

const emailInput = z.object({ email: loginEmailSchema }).strict();
const verifyInput = emailInput.extend({ code: z.string().regex(/^\d{6}$/) });
const finishInput = emailInput.extend({
  proof: z.string().regex(/^[0-9a-f]{64}$/),
  password: registrationPasswordSchema,
  confirmPassword: z.string().max(128),
}).refine(value => value.password === value.confirmPassword);

function digest(email: string, value: string, purpose: "code" | "proof"): string {
  return createHmac("sha256", parseRegistrationEnv().otpKey)
    .update(JSON.stringify(["student-recovery", purpose, email, value])).digest("hex");
}

/** Initiates Student recovery with the same response for every valid email. */
export const issueRecovery: RequestHandler = async (req, res, next) => {
  let stage = "configuration";
  try {
    validateMobileClient(req.get("x-client-platform"));
    const { email } = emailInput.parse(req.body);
    const code = String(randomInt(1_000_000)).padStart(6, "0");
    const codeDigest = digest(email, code, "code");
    stage = "database";
    const [result] = await prisma.$queryRaw<Array<{ issued: boolean }>>`
      SELECT public.oak_student_recovery_issue(${email}::text, ${codeDigest}::text) AS issued`;
    res.set("Cache-Control", "no-store").status(202).json({ accepted: true });
    if (result?.issued) {
      try {
        await createAssessmentEmailSender(parseRegistrationEnv())({
          to: email, subject: "Oak Sports Academy password reset code",
          text: `Your password reset code is ${code}. It expires in 10 minutes. Do not share it.`,
          idempotencyKey: randomUUID(),
        });
      } catch {
        // Respond uniformly even if delivery fails for an eligible email.
      }
    }
  } catch (error) {
    if (process.env.NODE_ENV === "development" && !(error instanceof z.ZodError) && !(error instanceof ApiError)) {
      const meta = error && typeof error === "object" && "meta" in error ? error.meta : null;
      const code = meta && typeof meta === "object" && "code" in meta ? meta.code : null;
      const sqlState = typeof code === "string" && /^[A-Z0-9]{5}$/.test(code) ? ` (SQLSTATE ${code})` : "";
      console.warn(`Student password recovery request failed at ${stage}${sqlState}.`);
    }
    next(error);
  }
};

/** Exchanges a valid single-use code for an opaque reset proof. */
export const verifyRecovery: RequestHandler = async (req, res, next) => {
  try {
    validateMobileClient(req.get("x-client-platform"));
    const { email, code } = verifyInput.parse(req.body);
    const proof = randomBytes(32).toString("hex");
    const [result] = await prisma.$queryRaw<Array<{ verified: boolean }>>`
      SELECT public.oak_student_recovery_verify(${email}, ${digest(email, code, "code")}, ${digest(email, proof, "proof")}) AS verified`;
    if (!result?.verified) throw new ApiError("VALIDATION_ERROR");
    res.set("Cache-Control", "no-store").json({ proof });
  } catch (error) { next(error); }
};

/** Consumes the reset proof and atomically sets the password and revokes sessions. */
export const finishRecovery: RequestHandler = async (req, res, next) => {
  try {
    validateMobileClient(req.get("x-client-platform"));
    const { email, proof, password } = finishInput.parse(req.body);
    const proofDigest = digest(email, proof, "proof");
    await prisma.$transaction(async tx => {
      const [current] = await tx.$queryRaw<Array<{ hash: string | null }>>`
        SELECT public.oak_student_recovery_current_hash(${email}, ${proofDigest}) AS hash`;
      if (!current?.hash) throw new ApiError("VALIDATION_ERROR");
      if (await verifyPassword(password, current.hash)) throw new ApiError("PASSWORD_UNCHANGED");
      const passwordHash = await hashPassword(password);
      const [result] = await tx.$queryRaw<Array<{ updated: boolean }>>`
        SELECT public.oak_student_recovery_finish(${email}, ${proofDigest}, ${passwordHash}) AS updated`;
      if (!result?.updated) throw new ApiError("VALIDATION_ERROR");
    });
    res.set("Cache-Control", "no-store").json({ updated: true });
  } catch (error) { next(error); }
};
