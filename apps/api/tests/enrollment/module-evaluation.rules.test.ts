import {describe,expect,it} from "vitest";
import {MODULE_EVALUATION_CHECKLISTS,MODULE_EVALUATION_CHECKLIST_VERSION,moduleEvaluationGuidance} from "@oak/shared";
import {recordModuleChecklistSchema,recordModule3ChecklistSchema,chooseModuleNextStepSchema} from "../../src/modules/enrollment/module-evaluation.schemas.js";
const base={operationId:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",expectedVersion:0,module:1,
  checklistVersion:MODULE_EVALUATION_CHECKLIST_VERSION,demonstratedCriterionIds:[],result:"Passed",confirmed:true};
describe("explicit module checklist decisions and advisory progression",()=>{
  it("requires a versioned separate appointment for Module 3 without accepting paid or promotion authority",()=>{
    const value={...base,module:3,appointmentId:"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",appointmentVersion:1};
    expect(recordModule3ChecklistSchema.parse(value)).toEqual(value);
    expect(recordModule3ChecklistSchema.parse({...value,result:"Needs improvement",demonstratedCriterionIds:MODULE_EVALUATION_CHECKLISTS[3].map(item=>item.id)}).result).toBe("Needs improvement");
    for(const patch of [{appointmentId:undefined},{appointmentId:"bad"},{appointmentVersion:0},{appointmentVersion:1.5},
      {module:1},{attendanceIds:[]},{packageId:base.operationId},{promote:true},{result:"Failed"},
      {demonstratedCriterionIds:["foundations","foundations"]},{demonstratedCriterionIds:["punches"]}]){
      expect(recordModule3ChecklistSchema.safeParse({...value,...patch}).success).toBe(false);
    }
  });
  it("accepts only an explicit next-step preference without owner or destination authority",()=>{
    const value={operationId:base.operationId,expectedVersion:0,choice:"repeat",confirmed:true};
    expect(chooseModuleNextStepSchema.parse(value)).toEqual(value);
    expect(chooseModuleNextStepSchema.parse({...value,choice:"proceed"}).choice).toBe("proceed");
    for(const patch of [{studentId:base.operationId},{targetModule:2},{confirmed:false},{choice:"regular"},{expectedVersion:-1}]){
      expect(chooseModuleNextStepSchema.safeParse({...value,...patch}).success).toBe(false);
    }
  });
  it.each([1,2,3] as const)("offers the same next stage after either result for Module %s",module=>{
    const passed=moduleEvaluationGuidance(module,"Passed"),repeat=moduleEvaluationGuidance(module,"Needs improvement");
    expect(passed.proceedTo).toBe(module===1 ? "Module 2" : module===2 ? "Module 3" : "Regular Training");
    expect(repeat.proceedTo).toBe(passed.proceedTo);expect(repeat.repeatModule).toBe(module);
    expect(repeat.recommendation).toBe(`Recommended to repeat Module ${module}`);expect(passed.recommendedAction).toBe("proceed");
  });
  it("keeps the assessor's decision independent of demonstrated count",()=>{
    expect(recordModuleChecklistSchema.parse(base).result).toBe("Passed");
    expect(recordModuleChecklistSchema.parse({...base,result:"Needs improvement",demonstratedCriterionIds:MODULE_EVALUATION_CHECKLISTS[1].map(item=>item.id)}).result).toBe("Needs improvement");
  });
  it("retains supplied checklist topics with stable unique module-local IDs",()=>{
    expect([1,2,3].map(module=>MODULE_EVALUATION_CHECKLISTS[module as 1|2|3].length)).toEqual([9,7,5]);
    for(const items of Object.values(MODULE_EVALUATION_CHECKLISTS)) expect(new Set(items.map(item=>item.id)).size).toBe(items.length);
  });
  it("refuses duplicate/foreign criteria, implicit scores, unconfirmed or malformed decisions",()=>{
    for(const patch of [{demonstratedCriterionIds:["punches","punches"]},{module:3,demonstratedCriterionIds:["punches"]},
      {module:4},{result:undefined},{result:"Failed"},{score:100},{recommendation:"proceed"},{studentId:base.operationId},
      {confirmed:false},{checklistVersion:"future"},{remarks:" "},{expectedVersion:-1}]){
      expect(recordModuleChecklistSchema.safeParse({...base,...patch}).success).toBe(false);
    }
  });
});
