import type { EnrollmentProgram, RegistrationStudentType, RenewalEligibility, RenewalModule, RenewalOfferCode } from "@oak/shared";

const MAX_INT = 2_147_483_647;
const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;

function integer(value: number, minimum = 0): number {
  if (!Number.isInteger(value) || value < minimum || value > MAX_INT) throw new RangeError("Invalid renewal integer.");
  return value;
}

function instant(value: string): Date {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value || date.getUTCFullYear() < 1900 || date.getUTCFullYear() > 9998) {
    throw new RangeError("Invalid renewal UTC instant.");
  }
  return date;
}

/**
 * Add one Manila calendar month using the academy's fixed UTC+08:00 business zone.
 * @param confirmedAt Trusted confirmation instant in canonical UTC millisecond ISO form.
 * @returns UTC end instant, same Manila wall time with month-end day clamped.
 * @throws RangeError for invalid/out-of-range dates. Pure; does not read the clock or activate a package.
 */
export function renewalMonthEnd(confirmedAt: string): string {
  const local = new Date(instant(confirmedAt).getTime() + MANILA_OFFSET_MS);
  const year = local.getUTCFullYear(); const month = local.getUTCMonth();
  const lastDay = new Date(Date.UTC(year, month + 2, 0)).getUTCDate();
  const end = new Date(Date.UTC(year, month + 1, Math.min(local.getUTCDate(), lastDay), local.getUTCHours(),
    local.getUTCMinutes(), local.getUTCSeconds(), local.getUTCMilliseconds()) - MANILA_OFFSET_MS).toISOString();
  return instant(end).toISOString();
}

/**
 * Compute base/medical totals without a policy cap on medical credits.
 * @param medicalCredits Trusted count of distinct credits locked for this activation.
 * @returns Ten base sessions plus the exact medical count.
 * @throws RangeError on negative/fractional counts or SQL integer overflow. Pure; no redemption side effects.
 */
export function renewalSessionTotals(medicalCredits: number): Readonly<{ baseSessions: 10; redeemedMedicalSessions: number; totalSessions: number }> {
  integer(medicalCredits);
  return { baseSessions: 10, redeemedMedicalSessions: medicalCredits, totalSessions: integer(10 + medicalCredits, 10) };
}

/**
 * Evaluate only expiry/exhaustion; authorization and Pending/ownership checks remain transactional.
 * @param current Trusted current package projection, or null before any paid package.
 * @param now Trusted server UTC instant; never a Student-supplied clock.
 * @returns Eligibility with an explicit reason; expiry is inclusive at the boundary.
 * @throws RangeError for invalid dates or inconsistent counts. Pure, no account/progress changes.
 */
export function renewalEligibility(current: Readonly<{ endsAt: string; totalSessions: number; usedSessions: number }> | null, now: string): RenewalEligibility {
  const nowMs = instant(now).getTime();
  if (!current) return { eligible: false, reason: "NoPackage" };
  integer(current.totalSessions, 10); integer(current.usedSessions);
  if (current.usedSessions > current.totalSessions) throw new RangeError("Invalid package usage.");
  const expired = nowMs >= instant(current.endsAt).getTime();
  const exhausted = current.usedSessions === current.totalSessions;
  return { eligible: expired || exhausted, reason: expired ? exhausted ? "ExpiredAndExhausted" : "Expired" : exhausted ? "Exhausted" : "TooEarly" };
}

/**
 * Derive the supported next Group product from server-owned assessment state.
 * @param input Trusted Student type, recorded completion and new Experienced program choice.
 * @returns Module 1 repeat, Module 2 progression/continuation or Experienced Group.
 * @throws RangeError for invalid module order or incompatible/missing program. Pure; never completes modules.
 */
export function renewalProduct(input: Readonly<{ studentType: RegistrationStudentType; module1Complete: boolean; module2Complete: boolean; program?: EnrollmentProgram }>): Readonly<{ offerCode: RenewalOfferCode; module: RenewalModule | null; program: EnrollmentProgram | null }> {
  if (input.module2Complete && !input.module1Complete) throw new RangeError("Invalid module sequence.");
  if (input.studentType === "experienced") {
    if (!input.program || !["kyorugi", "poomsae", "mixed"].includes(input.program) || input.module1Complete || input.module2Complete) throw new RangeError("Invalid Experienced renewal choices.");
    return { offerCode: "EXPERIENCED_GROUP_RENEWAL", module: null, program: input.program };
  }
  if (input.studentType !== "newly-white-belt" || input.program !== undefined) throw new RangeError("Invalid module renewal choices.");
  return input.module1Complete ? { offerCode: "MODULE_2_GROUP_RENEWAL", module: 2, program: null }
    : { offerCode: "MODULE_1_GROUP_RENEWAL", module: 1, program: null };
}

/**
 * Check assessment prerequisites from trusted paid history, not session counts.
 * @param input Server-owned type, target module, paid-source and prior completion facts.
 * @returns Whether a new completion is permissible; actual versions/actor are checked in SQL.
 * @remarks Pure, no exceptions or side effects for typed inputs; does not infer an assessment result.
 */
export function canCompleteModule(input: Readonly<{ studentType: RegistrationStudentType; module: RenewalModule; hasPaidTraining: boolean; alreadyComplete: boolean; module1Complete: boolean }>): boolean {
  return input.studentType === "newly-white-belt" && input.hasPaidTraining && !input.alreadyComplete
    && (input.module === 1 || input.module === 2 && input.module1Complete);
}

/**
 * Preserve module dependencies before an assessed completion reversal.
 * @param input Trusted dependent claim/completion facts, read under the shared Student lock.
 * @returns False for any dependent Pending/Confirmed claim or completed dependent module.
 * @remarks Pure, no exceptions or side effects; rejected history alone is not a blocker.
 */
export function canReverseModule(input: Readonly<{ hasDependentPending: boolean; hasDependentConfirmed: boolean; hasCompletedDependentModule: boolean }>): boolean {
  return !input.hasDependentPending && !input.hasDependentConfirmed && !input.hasCompletedDependentModule;
}

/**
 * Reconcile a quote's progression snapshot before submission, honoring a valid submitted Pending quote.
 * @param quotedVersion Persisted progression version frozen in the quote.
 * @param currentVersion Server-read current progression version.
 * @param validSubmittedPending True only for an existing validated Pending claim, never raw client input.
 * @returns Whether progression alone permits the snapshot; predecessor/payment checks still apply.
 * @throws RangeError for invalid versions. Pure; does not reprice or mutate a quote.
 */
export function renewalQuoteProgressMatches(quotedVersion: number, currentVersion: number, validSubmittedPending: boolean): boolean {
  integer(quotedVersion, 1); integer(currentVersion, 1);
  return validSubmittedPending || quotedVersion === currentVersion;
}
