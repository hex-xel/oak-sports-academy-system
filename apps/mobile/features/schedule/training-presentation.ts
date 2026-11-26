import type { ScheduledTrainingKind } from "@oak/shared";

/**
 * Name a validated recorded session using the approved mobile mockup labels.
 * @param kind Server-recorded Group or private training identity.
 * @returns Display title; pure, with no requests, state changes or eligibility inference.
 */
export function scheduledTrainingTitle(kind: ScheduledTrainingKind): string {
  const titles: Record<ScheduledTrainingKind,string> = {
    "module-1-group": "Module 1", "module-2-group": "Module 2", "experienced-group": "Regular Training", "experienced-elite": "Elite Training",
  };
  return titles[kind];
}

/**
 * Describe the class format without presenting private coaching as a Group class.
 * @param kind Validated server-recorded session identity.
 * @returns Approved class-format copy; pure, with no side effects or access changes.
 */
export function scheduledClassLabel(kind: ScheduledTrainingKind): string {
  return kind === "experienced-elite" ? "One-on-One Private Coaching" : "Group Class";
}
