import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { CompleteModuleRequest, CreateRenewalCheckoutRequest, DecideRenewalPaymentRequest, SubmitRenewalPaymentRequest } from "@oak/shared";
import { moduleCompletionSchema, moduleReversalSchema, renewalCheckoutSchema, renewalDecisionSchema,
  renewalHistoryQuerySchema, renewalModuleParamSchema, renewalPaymentSchema, renewalProgressQuerySchema,
  renewalReceiptMetadataSchema } from "../../src/modules/enrollment/renewal.schemas.js";

const checkout = { operationId: randomUUID(), offerId: randomUUID(), offerVersion: 1,
  expectedCurrentPackageVersion: 1, expectedProgressVersion: 1, frequency: 2, availability: "weekday" };
const payment = { operationId: randomUUID(), checkoutId: randomUUID(), method: "gcash", amountSentCentavos: 399900,
  reference: "  Demo-Renewal  ", receiptId: randomUUID() };
const completion = { operationId: randomUUID(), expectedVersion: 1, assessmentNote: "  Academy assessment passed.  ", confirmed: true };

describe("renewal request contracts and protected fields", () => {
  it("has DTO-compatible parsed inputs and preserves exact centavos and trimmed reference", () => {
    const choices: CreateRenewalCheckoutRequest = renewalCheckoutSchema.parse(checkout);
    const claim: SubmitRenewalPaymentRequest = renewalPaymentSchema.parse(payment);
    const assessed: CompleteModuleRequest = moduleCompletionSchema.parse(completion);
    const decision: DecideRenewalPaymentRequest = renewalDecisionSchema.parse({ operationId: randomUUID(), expectedVersion: 1, confirmed: true, decision: "REJECT", reason: " Wrong transfer. " });
    expect(choices.frequency).toBe(2);
    expect(claim).toMatchObject({ reference: "Demo-Renewal", amountSentCentavos: 399900 });
    expect(assessed.assessmentNote).toBe("Academy assessment passed.");
    expect(decision).toMatchObject({ decision: "REJECT", reason: "Wrong transfer." });
  });
  it.each(["studentId", "module", "currentPackageId", "creditIds", "totalSessions", "amountDueCentavos", "startsAt", "includesUniform"])("rejects checkout authority field %s", key => {
    expect(renewalCheckoutSchema.safeParse({ ...checkout, [key]: "injected" }).success).toBe(false);
  });
  it.each(["status", "purpose", "ownerId", "creditedSessions", "confirmedAt"])("rejects claim authority field %s", key => {
    expect(renewalPaymentSchema.safeParse({ ...payment, [key]: "injected" }).success).toBe(false);
  });
  it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648, "399900"])("rejects invalid centavos %s", amountSentCentavos => {
    expect(renewalPaymentSchema.safeParse({ ...payment, amountSentCentavos }).success).toBe(false);
  });
  it("requires receipt identity and rejects URL/legacy receipt-less submissions", () => {
    const { receiptId: _receipt, ...withoutReceipt } = payment;
    expect(renewalPaymentSchema.safeParse(withoutReceipt).success).toBe(false);
    expect(renewalPaymentSchema.safeParse({ ...payment, receiptId: "https://example.invalid/image.png" }).success).toBe(false);
    expect(renewalReceiptMetadataSchema.safeParse({ operationId: randomUUID(), storageKey: "foreign" }).success).toBe(false);
  });
  it.each([" ", "a".repeat(101), "ref\nINTERNAL", "非ASCII"])("rejects invalid reference %#", reference => {
    expect(renewalPaymentSchema.safeParse({ ...payment, reference }).success).toBe(false);
  });
  it("allows both methods and supported choices without accepting unsupported frequency or type", () => {
    expect(renewalPaymentSchema.safeParse({ ...payment, method: "qr_ph" }).success).toBe(true);
    expect(renewalCheckoutSchema.safeParse({ ...checkout, frequency: 3, availability: "weekend", program: "mixed" }).success).toBe(true);
    expect(renewalCheckoutSchema.safeParse({ ...checkout, frequency: 4 }).success).toBe(false);
    expect(renewalCheckoutSchema.safeParse({ ...checkout, program: "elite" }).success).toBe(false);
  });
  it("requires explicit confirmation, version and bounded nonblank assessment/correction notes", () => {
    expect(moduleCompletionSchema.safeParse({ ...completion, confirmed: false }).success).toBe(false);
    expect(moduleCompletionSchema.safeParse({ ...completion, expectedVersion: 0 }).success).toBe(false);
    expect(moduleCompletionSchema.safeParse({ ...completion, assessmentNote: " " }).success).toBe(false);
    expect(moduleCompletionSchema.safeParse({ ...completion, assessmentNote: "a".repeat(301) }).success).toBe(false);
    expect(moduleReversalSchema.safeParse({ operationId: randomUUID(), expectedVersion: 2, confirmed: true, reason: "Incorrect assessment record." }).success).toBe(true);
    expect(moduleReversalSchema.safeParse({ operationId: randomUUID(), expectedVersion: 2, confirmed: true }).success).toBe(false);
  });
  it("requires reject reason and prevents Admin-selected activation totals", () => {
    const decision = { operationId: randomUUID(), expectedVersion: 1, confirmed: true, decision: "REJECT" };
    expect(renewalDecisionSchema.safeParse(decision).success).toBe(false);
    expect(renewalDecisionSchema.safeParse({ ...decision, reason: " " }).success).toBe(false);
    expect(renewalDecisionSchema.safeParse({ ...decision, decision: "CONFIRM" }).success).toBe(true);
    expect(renewalDecisionSchema.safeParse({ ...decision, decision: "CONFIRM", totalSessions: 12 }).success).toBe(false);
  });
  it("excludes deferred modules and unbounded/unscoped query inputs", () => {
    expect(renewalModuleParamSchema.parse("2")).toBe(2);
    for (const value of ["3", "01", "elite", 1]) expect(renewalModuleParamSchema.safeParse(value).success).toBe(false);
    expect(renewalHistoryQuerySchema.parse({})).toEqual({ limit: 20, activity: "background" });
    expect(renewalHistoryQuerySchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(renewalHistoryQuerySchema.safeParse({ studentId: randomUUID() }).success).toBe(false);
    expect(renewalHistoryQuerySchema.safeParse({ cursor: "https://foreign.invalid" }).success).toBe(false);
    expect(renewalProgressQuerySchema.safeParse({ activity: "interactive" }).success).toBe(true);
    expect(renewalProgressQuerySchema.safeParse({ accountId: randomUUID() }).success).toBe(false);
  });
});
