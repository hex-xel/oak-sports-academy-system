/** Newly White Belt module evaluated using its recorded curriculum revision. */
export type EvaluationModule=1|2|3;
/** Assessor-selected result; checked criteria never automatically determine this value. */
export type ModuleEvaluationResult="Passed"|"Needs improvement";
/** Immutable curriculum item identity and owner-supplied topic label. */
export type ModuleEvaluationCriterion=Readonly<{id:string;label:string}>;
/** Checklist version copied into saved attempts so later curriculum edits do not rewrite history. */
export const MODULE_EVALUATION_CHECKLIST_VERSION="2026-11-21-v1";
/** Supplied topics, kept grouped as written; not a weighted score or passing threshold. */
export const MODULE_EVALUATION_CHECKLISTS:Readonly<Record<EvaluationModule,readonly ModuleEvaluationCriterion[]>>={
  1:[
    {id:"introduction",label:"Introduction to Taekwondo"},{id:"meaning",label:"Meaning of Taekwondo"},
    {id:"coach",label:"Introduction of coach"},{id:"team",label:"Name of team"},
    {id:"punches",label:"Basic punches"},{id:"blockings",label:"Basic blockings"},
    {id:"stances",label:"Basic stances"},{id:"kicking",label:"Basic kicking exercises"},
    {id:"conditioning",label:"Plyometric activities for strength and conditioning"},
  ],
  2:[
    {id:"commands",label:"Basic commands"},{id:"movement",label:"Basic movement exercises / combinations of stances"},
    {id:"introduction",label:"Introduction to Taekwondo"},{id:"punches",label:"Basic punches"},
    {id:"blockings",label:"Basic blockings"},{id:"stances",label:"Basic stances"},
    {id:"tenets",label:"Introduction to the tenets of Taekwondo"},
  ],
  3:[
    {id:"foundations",label:"Foundations: Forms 1 and 2"},
    {id:"self-defense",label:"Self-defense 1, 2, 3, 4 and 5"},
    {id:"white-belt-self-defense",label:"White Belt self-defense"},
    {id:"promotion-test",label:"Pre-assessment promotion test"},{id:"questions",label:"Questions and answers"},
  ],
};
/** Strict write intent; Student, paid cycle, session count, recommendation and timestamps are server derived. */
export type RecordModuleChecklistRequest=Readonly<{operationId:string;expectedVersion:number;module:EvaluationModule;
  checklistVersion:typeof MODULE_EVALUATION_CHECKLIST_VERSION;demonstratedCriterionIds:readonly string[];
  result:ModuleEvaluationResult;remarks?:string;confirmed:true}>;
/** Separate Module 3 appointment checklist intent. Booking ownership, published state and elapsed time are server checked.
 * The appointment version prevents silently assessing a rescheduled booking; this intent never consumes paid attendance.
 */
export type RecordModule3ChecklistRequest=Omit<RecordModuleChecklistRequest,"module">&Readonly<{
  module:3;appointmentId:string;appointmentVersion:number;
}>;
/** Bounded Admin editor hints; availability is rechecked transactionally when recording. No private membership/application IDs. */
export type AdminModule3ChecklistContext=Readonly<{studentId:string;version:number;canRecord:boolean;hasMore:boolean;retrievedAt:string;
  appointments:readonly Readonly<{id:string;version:number;startsAt:string;endsAt:string}>[]}>;
/** Advisory choices after a recorded evaluation; actual paid eligibility is checked separately. */
export type ModuleEvaluationGuidance=Readonly<{recommendation:string;proceedTo:"Module 2"|"Module 3"|"Regular Training";
  repeatModule:EvaluationModule;recommendedAction:"proceed"|"repeat"}>;
/** Own immutable result; the attempt ID also identifies its result notification. */
export type OwnModuleChecklistResult=Readonly<{id:string;module:EvaluationModule;attempt:number;checklistVersion:string;
  checklist:readonly ModuleEvaluationCriterion[];demonstratedCriterionIds:readonly string[];result:ModuleEvaluationResult;
  remarks:string|null;recordedAt:string;guidance:ModuleEvaluationGuidance}>;
/** Bounded descending own result feed; no attendance, payment or other-Student evidence is exposed. */
export type OwnModuleChecklistPage=Readonly<{studentId:string;retrievedAt:string;items:readonly OwnModuleChecklistResult[];nextCursor:string|null}>;
/** Immutable actor-operation receipt; no private checklist remarks, attendance evidence or payment authority. */
export type ModuleChecklistReceipt=Readonly<{operationId:string;studentId:string;module:EvaluationModule;attemptId:string;attempt:number}>;
/** Advisory current editor hints; ten usable Present records are required again at save time. */
export type AdminModuleChecklistAvailability=Readonly<{module:1|2;version:number;qualifyingPresentSessions:number;canRecord:boolean}>;
/** Authorized Student-scoped editor context and immutable history; contains no raw attendance/payment evidence. */
export type AdminModuleChecklistPage=OwnModuleChecklistPage&Readonly<{eligibleStudent:boolean;modules:readonly AdminModuleChecklistAvailability[]}>;
/** Explicit preference after assessment; the paid/application workflow remains separately authorized. */
export type ModuleNextStep="proceed"|"repeat";
/** Versioned confirmed preference; identity and destination are derived from the own assessment. */
export type ChooseModuleNextStepRequest=Readonly<{operationId:string;expectedVersion:number;choice:ModuleNextStep;confirmed:true}>;
/** Immutable own preference receipt, including on exact original-operation replay. */
export type ModuleNextStepReceipt=Readonly<{studentId:string;attemptId:string;operationId:string;choice:ModuleNextStep;version:number;recordedAt:string}>;
/** Current own preference; corrected or superseded assessments are read-only. */
export type OwnModuleNextStep=Readonly<{studentId:string;attemptId:string;canChoose:boolean;version:number;choice:ModuleNextStepReceipt|null}>;

/**
 * Describe the owner's advisory proceed/repeat rule for an already recorded evaluation.
 * @param module Assessed module. @param result Explicit assessor decision, independent of checked count.
 * @returns Next-stage and repeat choices; both are advisory even when repeat is recommended.
 * @throws RangeError for unsupported input. No payment grant, module write or belt promotion occurs.
 */
export function moduleEvaluationGuidance(module:EvaluationModule,result:ModuleEvaluationResult):ModuleEvaluationGuidance{
  if(![1,2,3].includes(module) || !["Passed","Needs improvement"].includes(result)) throw new RangeError("Invalid module evaluation.");
  const proceedTo=module===1 ? "Module 2" : module===2 ? "Module 3" : "Regular Training";
  return {proceedTo,repeatModule:module,recommendedAction:result==="Passed" ? "proceed" : "repeat",
    recommendation:result==="Passed" ? `Recommended to proceed to ${proceedTo}` : `Recommended to repeat Module ${module}`};
}
