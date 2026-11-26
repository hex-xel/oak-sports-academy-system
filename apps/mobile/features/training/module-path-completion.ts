import type {Module3Attempt,YellowBeltPromotion} from "@oak/shared";
/** Derive pathway completion from recorded prerequisites and a passing final evaluation; a recommendation or pending application alone cannot complete training. */
export function modulePathCompletion(modules:readonly {module:number;state:string}[]|undefined,
 evaluation:{latestAttempt:Module3Attempt|null;promotion:YellowBeltPromotion|null}|null){
 const prerequisites=!!modules?.some(row=>row.module===1&&row.state==="Completed")&&!!modules?.some(row=>row.module===2&&row.state==="Completed");
 const module3Completed=prerequisites&&!!evaluation&&(evaluation.latestAttempt?.result==="Passed"||!!evaluation.promotion);
 return {module3Completed,allModulesCompleted:module3Completed};
}
