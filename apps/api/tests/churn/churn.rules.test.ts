import {describe,it,expect} from "vitest";
import {assessChurn,deriveChurnInputs,trainChurnModel} from "@oak/shared";
import {churnWriteSchema,writeChurn} from "../../src/modules/churn/churn.service.js";
import type {Prisma} from "@prisma/client";
describe("synthetic CART inputs and intent boundaries",()=>{
 it("derives attendance rather than letting a displayed risk invent session accounting",()=>{
  expect(deriveChurnInputs({grantedSessions:10,attendance:["Present","Absent","Excused","Absent","Absent"]})).toEqual({consecutiveAbsences:2,remainingSessions:6});
  expect(deriveChurnInputs({grantedSessions:10,attendance:["Absent","Present"]}).consecutiveAbsences).toBe(0);
 });
 it("rejects impossible balances and malformed numeric risk inputs",()=>{
  expect(()=>deriveChurnInputs({grantedSessions:1,attendance:["Present","Absent"]})).toThrow();
  for(const n of [-1,NaN,1.5,101])expect(()=>assessChurn({consecutiveAbsences:n,remainingSessions:1})).toThrow();
 });
 it("learns deterministic Gini splits and provides an exact path rather than a confidence claim",()=>{
  expect(trainChurnModel()).toEqual(trainChurnModel());
  expect(assessChurn({consecutiveAbsences:0,remainingSessions:6})).toMatchObject({classification:"Low risk",modelVersion:"synthetic-cart-v1",trainingSamples:12});
  const result=assessChurn({consecutiveAbsences:5,remainingSessions:4});expect(result.classification).toBe("At risk");expect(result.path.length).toBeGreaterThan(0);expect(result).not.toHaveProperty("confidence");
 });
 it("requires confirmation and original version and rejects browser-provided classification",()=>{
  const base={kind:"ASSESS",operationId:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",expectedVersion:0,confirmed:true};
  expect(churnWriteSchema.safeParse(base).success).toBe(true);
  for(const body of [{...base,assessment:{classification:"Low risk"}},{...base,confirmed:false},{...base,expectedVersion:-1}])expect(churnWriteSchema.safeParse(body).success).toBe(false);
 });
 it("creates the assessment server-side and maps stale receipt conflicts",async()=>{
  const source={id:"SYN-001",name:"Synthetic Student",program:"Module 1",grantedSessions:10,attendance:["Present","Absent"],datasetVersion:"synthetic-history-v1",version:0,history:[],historyTruncated:false};
  const calls:unknown[][]=[];let count=0;
  const tx={$queryRaw:async(...args:unknown[])=>{calls.push(args);return ++count===1?[{value:[source]}]:[{value:{outcome:"CONFLICT"}}];}} as unknown as Prisma.TransactionClient;
  await expect(writeChurn(tx,source.id,{kind:"ASSESS",operationId:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",expectedVersion:0,confirmed:true})).rejects.toMatchObject({code:"ENROLLMENT_CONFLICT"});
  expect(calls[1]?.some(value=>typeof value==="string"&&value.includes('"modelVersion":"synthetic-cart-v1"'))).toBe(true);
 });
});
