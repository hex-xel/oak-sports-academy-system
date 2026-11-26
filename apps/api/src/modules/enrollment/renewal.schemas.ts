import { z } from "zod";

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const version = z.number().int().min(1).max(2_147_483_647);
const note = z.string().max(600).trim().min(1).max(300);

/** Strict assessed completion; server checks Admin, paid source, module order and current version. */
export const moduleCompletionSchema = z.object({
  operationId: uuid, expectedVersion: version, assessmentNote: note, confirmed: z.literal(true),
}).strict();
/** Strict audited reversal; dependency checks must run under the shared Student lock. */
export const moduleReversalSchema = z.object({
  operationId: uuid, expectedVersion: version, reason: note, confirmed: z.literal(true),
}).strict();
/** Route module allowlist, deliberately excluding Module 3 and arbitrary numeric coercion. */
export const renewalModuleParamSchema = z.enum(["1", "2"]).transform(value => value === "1" ? 1 as const : 2 as const);
/** New-package preferences only; session ownership and actual offered module are server derived. */
export const renewalCheckoutSchema = z.object({
  operationId: uuid, offerId: uuid, offerVersion: version,
  expectedCurrentPackageVersion: version, expectedProgressVersion: version,
  frequency: z.union([z.literal(2), z.literal(3)]), availability: z.enum(["weekday", "weekend"]),
  program: z.enum(["kyorugi", "poomsae", "mixed"]).optional(),
}).strict().transform(({ program, ...choices }) => program === undefined ? choices : { ...choices, program });
/** Required own Ready receipt; no price/state/current-pointer/credit selection override. */
export const renewalPaymentSchema = z.object({
  operationId: uuid, checkoutId: uuid, method: z.enum(["gcash", "qr_ph"]),
  amountSentCentavos: z.number().int().min(1).max(2_147_483_647),
  reference: z.string().max(200).trim().min(1).max(100).regex(/^[\x20-\x7e]+$/), receiptId: uuid,
}).strict();
/** Explicit terminal decision; reject requires a private bounded note and confirm has no override fields. */
export const renewalDecisionSchema = z.discriminatedUnion("decision", [
  z.object({ operationId: uuid, expectedVersion: version, confirmed: z.literal(true), decision: z.literal("CONFIRM") }).strict(),
  z.object({ operationId: uuid, expectedVersion: version, confirmed: z.literal(true), decision: z.literal("REJECT"), reason: note }).strict(),
]);
/** Own/Admin scoped keyset inputs; cursor signature/actor/filter binding requires server checking. */
export const renewalHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(1024).regex(/^[A-Za-z0-9_-]+$/).optional(),
  activity: z.enum(["background", "interactive"]).default("background"),
}).strict();
/** Background progress reads never renew idle expiry unless an explicit successful refresh requests it. */
export const renewalProgressQuerySchema = z.object({ activity: z.enum(["background", "interactive"]).default("background") }).strict();
/** Bind receipt upload intent to its route checkout; actual bytes still require the existing decoder. */
export const renewalReceiptMetadataSchema = z.object({ operationId: uuid }).strict();
