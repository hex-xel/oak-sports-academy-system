/** Synthetic-only risk inputs, derived from settled chronological attendance and package accounting. */
export type ChurnInputs={consecutiveAbsences:number;remainingSessions:number};
/** Immutable synthetic scenario. Records never reference actual academy users. */
export type ChurnScenario={id:string;name:string;program:string;grantedSessions:number;attendance:("Present"|"Absent"|"Excused")[];datasetVersion:string};
/** Explainable bounded binary CART node, trained with Gini impurity. */
export type ChurnTree={atRisk:boolean;samples:number}|{feature:keyof ChurnInputs;threshold:number;left:ChurnTree;right:ChurnTree};
/** Synthetic model identity; changing data or learner requires a new version. */
export const CHURN_MODEL_VERSION="synthetic-cart-v1";
/** Version of isolated history fixtures; never denotes real training observations. */
export const CHURN_DATASET_VERSION="synthetic-history-v1";
const samples=[ [0,8,0],[0,2,0],[1,0,0],[1,5,0],[2,6,0],[2,1,1],[3,2,1],[3,5,0],[4,5,1],[5,3,1],[5,7,1],[6,1,1] ] as const;
type Sample={consecutiveAbsences:number;remainingSessions:number;label:number};
const impurity=(rows:Sample[])=>{const rate=rows.filter(row=>row.label===1).length/rows.length;return 2*rate*(1-rate);};
function fit(rows:Sample[],depth=0):ChurnTree{
 const leaf={atRisk:rows.filter(row=>row.label===1).length>rows.length/2,samples:rows.length};
 if(depth===3||rows.length<4||impurity(rows)===0)return leaf;
 let best:{feature:keyof ChurnInputs;threshold:number;left:Sample[];right:Sample[];gain:number}|undefined;
 for(const feature of ["consecutiveAbsences","remainingSessions"] as const){
  const values=[...new Set(rows.map(row=>row[feature]))].sort((a,b)=>a-b);
  for(let i=1;i<values.length;i++){
   const threshold=(values[i-1]!+values[i]!)/2,left=rows.filter(row=>row[feature]<=threshold),right=rows.filter(row=>row[feature]>threshold);
   if(left.length<2||right.length<2)continue;
   const gain=impurity(rows)-(left.length*impurity(left)+right.length*impurity(right))/rows.length;
   if(gain>(best?.gain??0)+1e-12)best={feature,threshold,left,right,gain};
  }
 }
 return best?{feature:best.feature,threshold:best.threshold,left:fit(best.left,depth+1),right:fit(best.right,depth+1)}:leaf;
}
/** Train the deterministic synthetic model; returns a new bounded tree, without I/O. */
export function trainChurnModel():ChurnTree{return fit(samples.map(([consecutiveAbsences,remainingSessions,label])=>({consecutiveAbsences,remainingSessions,label})));}
/** Derive trailing unexcused absence streak and consumed balance; Excused breaks the streak and consumes no session. Throws on invalid history; pure. */
export function deriveChurnInputs(scenario:Pick<ChurnScenario,"grantedSessions"|"attendance">):ChurnInputs{
 if(!Number.isSafeInteger(scenario.grantedSessions)||scenario.grantedSessions<1||scenario.grantedSessions>100||scenario.attendance.length>100)throw new Error("Invalid synthetic history");
 let consecutiveAbsences=0,used=0;
 for(const mark of scenario.attendance){if(!["Present","Absent","Excused"].includes(mark))throw new Error("Invalid synthetic mark");if(mark!=="Excused")used++;consecutiveAbsences=mark==="Absent"?consecutiveAbsences+1:0;}
 if(used>scenario.grantedSessions)throw new Error("Invalid synthetic balance");
 return {consecutiveAbsences,remainingSessions:scenario.grantedSessions-used};
}
/** Classify with the versioned synthetic model and retain the exact decision path. No probability or real-world accuracy is inferred. */
export function assessChurn(inputs:ChurnInputs){
 if(Object.values(inputs).some(value=>!Number.isSafeInteger(value)||value<0||value>100))throw new Error("Invalid risk inputs");
 let node=trainChurnModel();const path:string[]=[];
 while(!("atRisk" in node)){const left=inputs[node.feature]<=node.threshold;path.push(`${node.feature==="consecutiveAbsences"?"Consecutive absences":"Remaining sessions"}: ${inputs[node.feature]} ${left?"<=":">"} ${node.threshold}`);node=left?node.left:node.right;}
 return {modelVersion:CHURN_MODEL_VERSION,trainingSamples:samples.length,inputs,classification:node.atRisk?"At risk" as const:"Low risk" as const,path,suggestion:node.atRisk?"Review missed classes and discuss support for returning to training.":"Continue regular attendance check-ins."};
}
/** Curated assessment snapshot saved by the server, never supplied by the browser. */
export type ChurnAssessment=ReturnType<typeof assessChurn>;
/** Append-only Admin event; follow-up refers to a recorded assessment. */
export type ChurnEvent={operationId:string;scenarioId:string;version:number;kind:"ASSESS"|"FOLLOW_UP";assessment:ChurnAssessment|null;status:"Open"|"Contacted"|"Resolved"|null;note:string|null;assessmentVersion:number|null;recordedAt:string};
/** Bounded Admin-only synthetic dashboard, including authoritative saved history. */
export type ChurnPage={synthetic:true;datasetVersion:string;modelVersion:string;trainingSamples:number;items:(ChurnScenario&{version:number;current:ChurnAssessment;history:ChurnEvent[];historyTruncated:boolean})[]};
