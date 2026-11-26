import {describe,expect,it} from "vitest";
import {parseBeltApplicationStatus} from "../../../mobile/features/training/belt-application-status.js";
const id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",date="2026-11-21T01:00:00.000Z";
describe("own evaluation application status",()=>{
 it("preserves legacy empty/pending responses and curates reviewed status without inventing a schedule",()=>{
  expect(parseBeltApplicationStatus({eligible:true,pending:null})).toEqual({eligible:true,pending:null,reviewed:null});
  expect(parseBeltApplicationStatus({eligible:true,pending:{id,submittedAt:date}}).pending).toEqual({id,submittedAt:date});
  expect(parseBeltApplicationStatus({eligible:false,pending:null,reviewed:{id,reviewedAt:date},appointment:{startsAt:date}})).toEqual({eligible:false,pending:null,reviewed:{id,reviewedAt:date}});
 });
 it("refuses conflicting, malformed and invented reviewed states",()=>{
  for(const patch of [{eligible:true},{pending:{id,submittedAt:date}},{reviewed:{id:"bad",reviewedAt:date}},{reviewed:{id,reviewedAt:"bad"}}]){
   expect(()=>parseBeltApplicationStatus({eligible:false,pending:null,reviewed:{id,reviewedAt:date},...patch})).toThrow();
  }
 });
});
