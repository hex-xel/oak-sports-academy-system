/**
 * Format a PHP amount draft with thousands separators and optional centavos.
 * @param value Editable amount; commas are thousands separators, never decimals.
 * @returns Display text, exact integer centavos or null, and actionable validation copy.
 * @remarks Pure; preserves invalid input rather than rounding or removing invalid characters.
 */
export function formatPhpAmountDraft(value: string): { display: string; centavos: number | null; error: string | null } {
  const raw = value.replace(/,/g, "");
  if (!raw) return { display: "", centavos: null, error: "Enter an amount." };
  if (!/^\d*(?:\.\d{0,2})?$/.test(raw)) return { display: value, centavos: null,
    error: "Use digits only, with an optional decimal point and up to 2 centavo digits (e.g. 6,499.50)." };
  const [whole = "", fraction] = raw.split(".");
  const digits = (whole || "0").replace(/^0+(?=\d)/, "");
  const centavos = Number(digits) * 100 + Number((fraction ?? "").padEnd(2, "0"));
  if (centavos > 2_147_483_647) return { display: value, centavos: null, error: "Amount is too large. Enter ₱21,474,836.47 or less." };
  const display = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction === undefined ? "" : `.${fraction}`);
  if (centavos < 1) return { display, centavos: null, error: "Enter an amount greater than ₱0.00." };
  return { display, centavos, error: null };
}

/**
 * Format an edit while refusing newly inserted malformed comma separators.
 * @param previous Previously displayed draft, including automatically inserted commas.
 * @param next New input text from typing, deletion or paste.
 * @returns Formatted draft and optional guidance when an ambiguous comma edit is refused.
 * @remarks Pure. Existing display separators may move during digit edits; a decimal-comma
 * entry must never silently become a different monetary amount. Refused edits keep the draft.
 */
export function formatPhpAmountEdit(previous: string, next: string): ReturnType<typeof formatPhpAmountDraft> & { warning: string | null } {
  let start = 0; let end = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start]) ++start;
  while (end < previous.length - start && end < next.length - start && previous[previous.length - end - 1] === next[next.length - end - 1]) ++end;
  const inserted = next.slice(start, next.length - end);
  if (inserted.includes(",") && !/^\d{1,3}(?:,\d{3})+(?:\.\d{0,2})?$/.test(next)) {
    return { ...formatPhpAmountDraft(previous), warning: "Commas are added automatically. Use a decimal point for centavos (e.g. 6,499.50)." };
  }
  return { ...formatPhpAmountDraft(next), warning: null };
}
