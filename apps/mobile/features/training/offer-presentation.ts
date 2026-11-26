import type { EnrollmentOffer } from "@oak/shared";

/** Display-only distinction for validated frozen first/renewal codes; no eligibility or I/O. */
export type TrainingFormat = "GROUP" | "ELITE";

/**
 * Identify a validated private offer for display; never authorizes enrollment.
 * @param code Validated server offer code. @returns Whether its recorded format is Elite; pure.
 */
export function isEliteOffer(code: string): boolean { return code.startsWith("EXPERIENCED_ELITE_"); }

/**
 * Select enabled catalog choices for the requested format without mixing packages.
 * @param offers Validated own-account catalog. @param format Student-selected class format.
 * @returns Eligible catalog entries only; pure, with no fabricated offers or prices.
 */
export function offersForFormat(offers: readonly EnrollmentOffer[], format: TrainingFormat): EnrollmentOffer[] {
  return offers.filter(offer => offer.enabled && (format === "ELITE"
    ? offer.studentType === "experienced" && isEliteOffer(offer.offerCode) : !isEliteOffer(offer.offerCode)));
}

/**
 * Name a validated frozen first/renewal package without treating private training as Group.
 * @param code Recorded offer code. @returns Display title, or neutral Training when absent; pure.
 */
export function offerTrainingTitle(code: string): string {
  return code.startsWith("MODULE_1_") ? "Module 1" : code.startsWith("MODULE_2_") ? "Module 2"
    : isEliteOffer(code) ? "Elite Training" : code.startsWith("EXPERIENCED_GROUP_") ? "Regular Training" : "Training";
}
