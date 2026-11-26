import {describe,expect,it} from "vitest";
import {modulePathCompletion} from "../../../mobile/features/training/module-path-completion.js";
const modules=[{module:1,state:"Completed"},{module:2,state:"Completed"}];
const passed={id:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",attempt:1,result:"Passed" as const,recordedAt:"2026-11-22T00:00:00.000Z"};
describe("completed Newly White Belt pathway",()=>{
 it("marks Module 3 and the full path complete on a recorded pass without waiting for promotion",()=>{
  expect(modulePathCompletion(modules,{latestAttempt:passed,promotion:null})).toEqual({module3Completed:true,allModulesCompleted:true});
 });
 it("does not infer completion from missing or failed evaluations",()=>{
  expect(modulePathCompletion(modules,null).allModulesCompleted).toBe(false);
  expect(modulePathCompletion(modules,{latestAttempt:null,promotion:null}).allModulesCompleted).toBe(false);
  expect(modulePathCompletion(modules,{latestAttempt:{...passed,result:"Failed"},promotion:null}).allModulesCompleted).toBe(false);
 });
 it("requires both recorded prerequisite completions",()=>{
  expect(modulePathCompletion([{module:1,state:"Completed"},{module:2,state:"InProgress"}],{latestAttempt:passed,promotion:null}).allModulesCompleted).toBe(false);
  expect(modulePathCompletion(undefined,{latestAttempt:passed,promotion:null}).allModulesCompleted).toBe(false);
 });
});
