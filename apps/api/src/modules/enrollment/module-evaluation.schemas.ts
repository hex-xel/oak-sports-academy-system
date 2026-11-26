import {z} from "zod";
import {MODULE_EVALUATION_CHECKLISTS,MODULE_EVALUATION_CHECKLIST_VERSION} from "@oak/shared";

/** Confirm a versioned own preference; never accepts owner, destination, payment or belt authority. */
export const chooseModuleNextStepSchema=z.object({operationId:z.string().uuid().transform(value=>value.toLowerCase()),
  expectedVersion:z.number().int().min(0).max(2147483646),choice:z.enum(["proceed","repeat"]),confirmed:z.literal(true)}).strict();

/**
 * Validate an explicit checklist decision, not its paid/session/owner eligibility.
 * @remarks No client score, recommendation, Student identity or package authority is accepted.
 * Server integration must validate cycle, 10th-session timing and version before committing.
 */
export const recordModuleChecklistSchema=z.object({
  operationId:z.string().uuid().transform(value=>value.toLowerCase()),
  expectedVersion:z.number().int().min(0).max(2_147_483_646),
  module:z.union([z.literal(1),z.literal(2),z.literal(3)]),
  checklistVersion:z.literal(MODULE_EVALUATION_CHECKLIST_VERSION),
  demonstratedCriterionIds:z.array(z.string().min(1).max(40)).max(9),
  result:z.enum(["Passed","Needs improvement"]),
  remarks:z.string().trim().min(1).max(1000).optional(),confirmed:z.literal(true),
}).strict().superRefine((value,context)=>{
  const allowed=new Set(MODULE_EVALUATION_CHECKLISTS[value.module].map(item=>item.id));
  if(new Set(value.demonstratedCriterionIds).size!==value.demonstratedCriterionIds.length
    || value.demonstratedCriterionIds.some(id=>!allowed.has(id))) context.addIssue({code:z.ZodIssueCode.custom,
      path:["demonstratedCriterionIds"],message:"Choose each demonstrated criterion once from this module's checklist."});
});

/** Validate the separate Module 3 appointment envelope and its saved curriculum decision.
 * @remarks This is a contract prerequisite only; no route accepts it until transactional booking checks exist.
 * Appointment identity/version are concurrency inputs, not proof of eligibility or attendance.
 */
export const recordModule3ChecklistSchema=z.object({
  operationId:z.string().uuid().transform(value=>value.toLowerCase()),
  expectedVersion:z.number().int().min(0).max(2147483646),
  module:z.literal(3),appointmentId:z.string().uuid().transform(value=>value.toLowerCase()),
  appointmentVersion:z.number().int().min(1).max(2147483647),
  checklistVersion:z.literal(MODULE_EVALUATION_CHECKLIST_VERSION),
  demonstratedCriterionIds:z.array(z.string().min(1).max(40)).max(5),
  result:z.enum(["Passed","Needs improvement"]),
  remarks:z.string().trim().min(1).max(1000).optional(),confirmed:z.literal(true),
}).strict().superRefine((value,context)=>{
  const allowed=new Set(MODULE_EVALUATION_CHECKLISTS[3].map(item=>item.id));
  if(new Set(value.demonstratedCriterionIds).size!==value.demonstratedCriterionIds.length
    ||value.demonstratedCriterionIds.some(id=>!allowed.has(id))) context.addIssue({code:z.ZodIssueCode.custom,
      path:["demonstratedCriterionIds"],message:"Choose each demonstrated criterion once from Module 3's checklist."});
});
