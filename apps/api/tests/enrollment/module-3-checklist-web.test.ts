import {describe,expect,it,vi} from "vitest";
import type {AdminModule3ChecklistContext,ModuleChecklistReceipt} from "../../../../packages/shared/src/module-evaluations.js";
import {createModule3ChecklistState} from "../../../web/src/components/admin/training/module-3-checklist-state.js";
import {parseModule3ChecklistContext,type Module3ChecklistClient,type Module3ChecklistIntent} from "../../../web/src/components/admin/training/module-3-checklist-client.js";
import {ModuleFailure} from "../../../web/src/components/admin/training/module-client.js";
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const page:AdminModule3ChecklistContext={studentId:id(1),version:0,canRecord:true,hasMore:false,retrievedAt:"2026-11-21T02:00:00.000Z",
 appointments:[{id:id(2),version:4,startsAt:"2026-11-20T01:00:00.000Z",endsAt:"2026-11-20T02:00:00.000Z"}]};
const receipt=(intent:Module3ChecklistIntent):ModuleChecklistReceipt=>({operationId:intent.body.operationId,studentId:intent.studentId,module:3,attempt:1,attemptId:id(9)});
function setup(){
 const identity=vi.fn<Module3ChecklistClient["identity"]>().mockResolvedValue(id(100));
 const read=vi.fn<Module3ChecklistClient["read"]>().mockResolvedValue(page),save=vi.fn<Module3ChecklistClient["save"]>().mockImplementation(async intent=>receipt(intent));
 const operation=vi.fn<Module3ChecklistClient["operation"]>().mockResolvedValue(null);
 const state=createModule3ChecklistState({identity,read,save,operation},()=>id(200));state.setContext(id(100),id(1));
 const review=()=>{state.chooseAppointment(id(2));state.check("questions",true);state.result("Needs improvement");state.remarks("Synthetic remarks");expect(state.review()).toBe(true);return state.getSnapshot().review!;};
 return {state,read,save,operation,identity,review};
}
describe("appointment-bound Admin checklist editor",()=>{
 it("curates bounded elapsed own hints without private authority",()=>{
  expect(parseModule3ChecklistContext({...page,applicationId:id(3)},id(1))).toEqual(page);
  expect(()=>parseModule3ChecklistContext(page,id(4))).toThrow();
  expect(()=>parseModule3ChecklistContext({...page,appointments:[{...page.appointments[0],endsAt:"2026-11-22T00:00:00.000Z"}]},id(1))).toThrow();
 });
 it("freezes appointment/version and explicit result, confirms once and preserves saved success if refresh fails",async()=>{
  const h=setup();await h.state.load();const intent=h.review();expect(intent.body).toMatchObject({appointmentId:id(2),appointmentVersion:4,module:3,result:"Needs improvement"});
  h.state.result("Passed");expect(h.state.getSnapshot().review).toEqual(intent);
  h.read.mockRejectedValueOnce(new ModuleFailure(502,"Refresh unavailable"));await Promise.all([h.state.confirm(),h.state.confirm()]);
  expect(h.save).toHaveBeenCalledTimes(1);expect(h.state.getSnapshot()).toMatchObject({pending:null,stale:true,receipt:receipt(intent)});
 });
 it("retains unknown intent and permits only original retry after read-only recovery",async()=>{
  const h=setup();await h.state.load();const intent=h.review();h.save.mockRejectedValueOnce(new ModuleFailure(0,"Unknown save"));await h.state.confirm();
  expect(h.state.getSnapshot().pending).toEqual(intent);await h.state.retryOriginal();expect(h.save).toHaveBeenCalledTimes(1);
  await h.state.recover();await h.state.retryOriginal();expect(h.save.mock.calls[1]?.[0]).toEqual(intent);
 });
 it("discards late Student replies and clears private state on account mismatch",async()=>{
  const h=setup();let done!:(value:AdminModule3ChecklistContext)=>void,started!:()=>void;const reading=new Promise<void>(resolve=>{started=resolve;});
  h.read.mockImplementationOnce(()=>new Promise(resolve=>{done=resolve;started();}));
  const pending=h.state.load();await reading;h.state.setContext(null,null);done(page);await pending;expect(h.state.getSnapshot().page).toBeNull();
  h.state.setContext(id(100),id(1));h.identity.mockResolvedValueOnce(id(101));await h.state.load();expect(h.state.getSnapshot()).toMatchObject({page:null,denied:true});
 });
});
