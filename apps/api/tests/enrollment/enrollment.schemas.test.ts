import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { enrollmentCheckoutSchema, enrollmentDecisionSchema, enrollmentPaymentSchema } from "../../src/modules/enrollment/enrollment.schemas.js";

describe("enrollment request trust boundary", () => {
  const claim = { operationId: randomUUID(), checkoutId: randomUUID(), method: "gcash", amountSentCentavos: 649900, reference: "  Demo-Ref  " };
  it("keeps trimmed original reference and rejects state/price authority injection", () => {
    expect(enrollmentPaymentSchema.parse(claim).reference).toBe("Demo-Ref");
    expect(enrollmentPaymentSchema.safeParse({ ...claim, status: "CONFIRMED" }).success).toBe(false);
    expect(enrollmentCheckoutSchema.safeParse({ operationId: randomUUID(), offerId: randomUUID(), offerVersion: 1,
      frequency: 2, availability: "weekday", amountDueCentavos: 1 }).success).toBe(false);
  });
  it.each([0, -1, 1.5, Number.NaN, 2147483648])("rejects invalid monetary input %s", amountSentCentavos => {
    expect(enrollmentPaymentSchema.safeParse({ ...claim, amountSentCentavos }).success).toBe(false);
  });
  it.each([" ", "a".repeat(101), "REF\nINTERNAL", "非ASCII"])("rejects invalid reference %#", reference => {
    expect(enrollmentPaymentSchema.safeParse({ ...claim, reference }).success).toBe(false);
  });
  it("requires explicit confirmation and a bounded version for an Admin decision", () => {
    const input = { operationId: randomUUID(), expectedVersion: 1, decision: "CONFIRM", confirmed: true };
    expect(enrollmentDecisionSchema.safeParse(input).success).toBe(true);
    expect(enrollmentDecisionSchema.safeParse({ ...input, confirmed: false }).success).toBe(false);
    expect(enrollmentDecisionSchema.safeParse({ ...input, expectedVersion: 0 }).success).toBe(false);
  });
});
