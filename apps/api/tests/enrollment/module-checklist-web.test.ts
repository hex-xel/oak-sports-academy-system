import {afterEach,describe,expect,it,vi} from "vitest";
import type {AdminModuleChecklistPage,ModuleChecklistReceipt} from "../../../../packages/shared/src/module-evaluations.js";
import {parseAdminModuleChecklists} from "../../../../packages/shared/src/module-checklist-view.js";
import {createChecklistState} from "../../../web/src/components/admin/training/checklist-state.js";
import {matchChecklistReceipt,type ChecklistClient,type ChecklistIntent} from "../../../web/src/components/admin/training/checklist-client.js";
import {ModuleFailure} from "../../../web/src/components/admin/training/module-client.js";
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
function page():AdminModuleChecklistPage{return {studentId:id(1),retrievedAt:"2026-11-21T01:00:00.000Z",eligibleStudent:true,
 modules:[{module:1,version:0,qualifyingPresentSessions:10,canRecord:true},{module:2,version:0,qualifyingPresentSessions:0,canRecord:false}],items:[],nextCursor:null};}
function receipt(intent:ChecklistIntent):ModuleChecklistReceipt{return {operationId:intent.body.operationId,studentId:intent.studentId,module:intent.body.module,attemptId:id(9),attempt:intent.body.expectedVersion+1};}
function harness(){
 const identity=vi.fn<ChecklistClient["identity"]>().mockResolvedValue(id(100));
 const read=vi.fn<ChecklistClient["read"]>().mockResolvedValue(page()),save=vi.fn<ChecklistClient["save"]>().mockImplementation(async intent=>receipt(intent));
 const operation=vi.fn<ChecklistClient["operation"]>().mockResolvedValue(null);
 let clock=1000;const state=createChecklistState({identity,read,save,operation},()=>id(200),()=>clock);state.setContext(id(100),id(1));
 return {state,identity,read,save,operation,advance:(milliseconds:number)=>{clock+=milliseconds;},ready:()=>state.load(),
  review:()=>{state.result("Needs improvement");state.check("punches",true);state.remarks("Synthetic Student-visible remarks");expect(state.review()).toBe(true);return state.getSnapshot().review!;}};
}
afterEach(()=>vi.restoreAllMocks());
describe("guarded Admin module checklist editor",()=>{
 it("validates eligibility hints, strips unrelated authority and refuses foreign/incoherent pages",()=>{
  expect(parseAdminModuleChecklists({...page(),attendanceIds:[id(4)]},id(1))).toEqual(page());
  expect(()=>parseAdminModuleChecklists(page(),id(2))).toThrow();
  expect(()=>parseAdminModuleChecklists({...page(),modules:[{...page().modules[0],qualifyingPresentSessions:9},page().modules[1]]},id(1))).toThrow();
 });
 it("requires an explicit result and freezes one reviewed original intent before one save",async()=>{
  const h=harness();await h.ready();expect(h.state.review()).toBe(false);
  h.state.chooseModule(2);h.state.result("Passed");expect(h.state.review()).toBe(false);h.state.discard();h.state.chooseModule(1);
  const original=h.review();h.state.result("Passed");h.state.check("punches",false);h.state.remarks("Changed");
  expect(h.state.getSnapshot().review).toEqual(original);
  await Promise.all([h.state.confirm(),h.state.confirm()]);expect(h.save).toHaveBeenCalledTimes(1);expect(h.save).toHaveBeenCalledWith(original);
  expect(h.state.getSnapshot()).toMatchObject({pending:null,review:null,result:"",checked:[],remarks:"",receipt:receipt(original)});
 });
 it("locks unknown saves and only retries the identical intent after read-only recovery finds no record",async()=>{
  const h=harness();await h.ready();const original=h.review();h.save.mockRejectedValueOnce(new ModuleFailure(502,"Uncertain"));
  await h.state.confirm();expect(h.state.getSnapshot().pending).toEqual(original);
  h.state.discard();h.state.chooseModule(2);expect(h.state.getSnapshot().pending).toEqual(original);
  await h.state.retryOriginal();expect(h.save).toHaveBeenCalledTimes(1);
  await h.state.recover();expect(h.operation).toHaveBeenCalledWith(original);expect(h.state.getSnapshot().canRetry).toBe(true);
  await h.state.retryOriginal();expect(h.save).toHaveBeenCalledTimes(2);expect(h.save).toHaveBeenLastCalledWith(original);expect(h.state.getSnapshot().pending).toBeNull();
 });
 it("recovers a committed receipt without saving again and rejects another target/version receipt",async()=>{
  const h=harness();await h.ready();const original=h.review();h.save.mockRejectedValueOnce(new ModuleFailure(0,"Disconnected"));await h.state.confirm();
  h.operation.mockResolvedValueOnce(receipt(original));await h.state.recover();expect(h.save).toHaveBeenCalledTimes(1);expect(h.state.getSnapshot().receipt).toEqual(receipt(original));
  expect(()=>matchChecklistReceipt({...receipt(original),studentId:id(2)},original)).toThrow();
  expect(()=>matchChecklistReceipt({...receipt(original),attempt:2},original)).toThrow();
 });
 it("keeps confirmed acknowledgement when refreshing eligibility fails",async()=>{
  const h=harness();await h.ready();h.review();h.read.mockRejectedValueOnce(new ModuleFailure(0,"Read failed"));await h.state.confirm();
  expect(h.state.getSnapshot()).toMatchObject({pending:null,stale:true,remarks:""});expect(h.state.getSnapshot().notice).toContain("was saved");
  expect(h.state.review()).toBe(false);expect(h.save).toHaveBeenCalledTimes(1);
 });
 it("preserves safe input after a definite stale conflict and requires a reload before new review",async()=>{
  const h=harness();await h.ready();h.review();h.save.mockRejectedValueOnce(new ModuleFailure(409,"Attendance changed"));await h.state.confirm();
  expect(h.state.getSnapshot()).toMatchObject({pending:null,stale:true,result:"Needs improvement",checked:["punches"],remarks:"Synthetic Student-visible remarks"});
  expect(h.state.review()).toBe(false);await h.state.load();expect(h.read).toHaveBeenCalledTimes(1);
  h.state.discard();h.read.mockResolvedValueOnce({...page(),modules:[{...page().modules[0]!,version:1},page().modules[1]!]});
  await h.state.load();h.review();expect(h.state.getSnapshot().review?.body.expectedVersion).toBe(1);expect(h.save).toHaveBeenCalledTimes(1);
 });
 it("preserves an uncertain original operation after a rate-limited retry",async()=>{
  const h=harness();await h.ready();const original=h.review();h.save.mockRejectedValueOnce(new ModuleFailure(502,"Uncertain"));await h.state.confirm();await h.state.recover();
  h.save.mockRejectedValueOnce(new ModuleFailure(429,"Wait",10));await h.state.retryOriginal();
  expect(h.state.getSnapshot()).toMatchObject({pending:original,retryAt:11000,canRetry:false});
  await h.state.recover();expect(h.operation).toHaveBeenCalledTimes(1);h.advance(10001);await h.state.recover();expect(h.operation).toHaveBeenCalledTimes(2);
 });
 it("clears private state if the verified Admin changes and discards a late previous-context reply",async()=>{
  const h=harness();await h.ready();h.review();h.identity.mockResolvedValueOnce(id(101));await h.state.confirm();
  expect(h.save).not.toHaveBeenCalled();expect(h.state.getSnapshot()).toMatchObject({page:null,denied:true,review:null,pending:null,remarks:""});
  const next=harness();let finish:((value:AdminModuleChecklistPage)=>void)|undefined,started:(()=>void)|undefined;
  const ready=new Promise<void>(resolve=>{started=resolve;});
  next.read.mockImplementationOnce(()=>{started?.();return new Promise(resolve=>{finish=resolve;});});const loading=next.ready();await ready;
  next.state.setContext(id(101),id(2));finish?.(page());await loading;expect(next.state.getSnapshot().page).toBeNull();
 });
});
