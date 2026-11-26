import { describe, expect, it } from "vitest";
import { formatPhpAmountDraft as formatFeeDraft, formatPhpAmountEdit } from "../../../../packages/shared/src/php-amount-input.js";

describe("Shared Admin and mobile PHP amount formatting", () => {
  it.each<[string, string, number]>([["999", "999", 99900], ["1000", "1,000", 100000], ["6499", "6,499", 649900],
    ["6,499.50", "6,499.50", 649950], ["6499.", "6,499.", 649900], ["0006499.5", "6,499.5", 649950],
    [".50", "0.50", 50], ["21474836.47", "21,474,836.47", 2147483647]])("formats %s without changing its exact amount", (value, display, centavos) => {
    expect(formatFeeDraft(value)).toEqual({ display, centavos, error: null });
  });
  it.each(["", "0", "-1", "6a499", "1.234", "1..2", "1e3", "21474836.48"])("refuses invalid fee %s without rounding or silently removing characters", value => {
    expect(formatFeeDraft(value).centavos).toBeNull(); expect(formatFeeDraft(value).error).toBeTruthy();
  });
  it("explains the amount limit for long numeric drafts", () => {
    expect(formatFeeDraft("22,222,22222222222222222").error).toBe("Amount is too large. Enter ₱21,474,836.47 or less.");
  });
  it("distinguishes existing auto separators from ambiguous inserted comma edits", () => {
    expect(formatPhpAmountEdit("1,000", "1,0000")).toMatchObject({ display: "10,000", centavos: 1000000, warning: null });
    expect(formatPhpAmountEdit("", "6,499.50")).toMatchObject({ display: "6,499.50", centavos: 649950, warning: null });
    expect(formatPhpAmountEdit("", "6,50")).toMatchObject({ display: "", centavos: null, warning: expect.any(String) });
    expect(formatPhpAmountEdit("650", "6,50")).toMatchObject({ display: "650", centavos: 65000, warning: expect.any(String) });
    expect(formatPhpAmountEdit("1,000", "1000")).toMatchObject({ display: "1,000", centavos: 100000, warning: null });
  });
});
