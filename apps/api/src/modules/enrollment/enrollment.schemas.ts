import { z } from "zod";

const version = z.number().int().min(1).max(2_147_483_647);
const centavos = z.number().int().min(1).max(2_147_483_647);

/** Strict own-checkout choices; type/program eligibility is rechecked against DB records. */
export const enrollmentCheckoutSchema = z.object({
  operationId: z.string().uuid(), offerId: z.string().uuid(), offerVersion: version,
  frequency: z.union([z.literal(2), z.literal(3)]), availability: z.enum(["weekday", "weekend"]),
  program: z.enum(["kyorugi", "poomsae", "mixed"]).optional(),
}).strict();
/** Exact full-amount claim; trimmed printable reference, no client state or payee authority. */
export const enrollmentPaymentSchema = z.object({
  operationId: z.string().uuid(), checkoutId: z.string().uuid(), method: z.enum(["gcash", "qr_ph"]),
  amountSentCentavos: centavos, reference: z.string().max(200).trim().min(1).max(100).regex(/^[\x20-\x7e]+$/),
  receiptId: z.string().uuid().optional(),
}).strict();
/** Versioned explicit terminal Admin decision; service/procedure enforces authority. */
export const enrollmentDecisionSchema = z.object({
  operationId: z.string().uuid(), expectedVersion: version, decision: z.enum(["CONFIRM", "REJECT"]),
  confirmed: z.literal(true), reason: z.string().trim().min(1).max(300).optional(),
}).strict();
/** Fee-only settings update; existing checkout/payment snapshots remain immutable. */
export const enrollmentOfferUpdateSchema = z.object({
  expectedVersion: version, amountDueCentavos: centavos, confirmed: z.literal(true),
}).strict();
/** Bounded history/list inputs; no target account may be selected on Student routes. */
export const enrollmentHistoryQuerySchema = z.object({
  cursor: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(50).default(20),
}).strict();
