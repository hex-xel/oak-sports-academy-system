import { z } from "zod";

const intent = {
  operationId: z.string().uuid(),
  expectedVersion: z.number().int().min(0).max(2_147_483_646),
  confirmed: z.literal(true),
};

/** Validate the explicit Admin request to record one Module 3 result. */
export const recordModule3EvaluationSchema = z.object({
  ...intent,
  result: z.enum(["Passed", "Failed"]),
}).strict();

/** Validate promotion intent tied to a specific passing attempt. */
export const confirmYellowBeltPromotionSchema = z.object({
  ...intent,
  evaluationId: z.string().uuid(),
}).strict();
