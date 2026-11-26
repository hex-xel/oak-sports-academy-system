import { afterEach,describe,expect,it,vi } from "vitest";
vi.mock("expo-constants",()=>({default:{}}));
vi.mock("expo-secure-store",()=>({}));
import type { AdminModuleProgressPage,ModuleProgressReceipt,StudentModuleProgressPage } from "../../../../packages/shared/src/renewals.js";
import { parseOwnModuleProgress,parseAdminModuleProgress } from "../../../../packages/shared/src/module-progress-view.js";
import { ModuleFailure,type ModuleClient,type ModuleIntent,matchModuleReceipt } from "../../../web/src/components/admin/training/module-client.js";
import { createModuleState } from "../../../web/src/components/admin/training/module-state.js";
import { createOwnModuleState } from "../../../mobile/features/training/module-progress-state.js";
import { ApiClientError } from "../../../mobile/lib/api.js";
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
function detail():AdminModuleProgressPage{return {studentId:id(1),enrollmentId:id(2),retrievedAt:"2026-11-15T01:00:00.000Z",modules:[
 {module:1,version:1,state:"InProgress",completedAt:null,hasPaidTraining:true,canComplete:true,canReverse:false},
 {module:2,version:1,state:"InProgress",completedAt:null,hasPaidTraining:false,canComplete:false,canReverse:false}],history:[],nextCursor:null};}
function receipt(intent:ModuleIntent):ModuleProgressReceipt{return {studentId:intent.studentId,operationId:intent.input.operationId,progressId:id(8),revisionId:id(9),recordedAt:"2026-11-15T01:00:00.000Z",
 progress:{module:intent.module,version:intent.input.expectedVersion+1,state:"Completed",completedAt:"2026-11-15T01:00:00.000Z"}};}
function ownPage():StudentModuleProgressPage{return {studentId:id(1),retrievedAt:detail().retrievedAt,modules:detail().modules.map(({module,version,state,completedAt})=>({module,version,state,completedAt})),history:[],nextCursor:null};}
function harness(){
 const identity=vi.fn<ModuleClient["identity"]>().mockResolvedValue(id(100)),list=vi.fn<ModuleClient["list"]>().mockResolvedValue({items:[{studentId:id(1),studentName:"Synthetic Student"}],nextCursor:null});
 const read=vi.fn<ModuleClient["read"]>().mockResolvedValue(detail()),save=vi.fn<ModuleClient["save"]>().mockImplementation(async intent=>receipt(intent)),operation=vi.fn<ModuleClient["operation"]>().mockResolvedValue(null);
 let clock=1000;const state=createModuleState({identity,list,read,save,operation},()=>id(200),()=>clock);state.setAccount(id(100));
 return {state,identity,list,read,save,operation,advance(ms:number){clock+=ms;},async ready(){await state.load();await state.select(id(1),"Synthetic Student");},review(){state.edit("Synthetic private assessment.");expect(state.review(1,"COMPLETE")).toBe(true);return state.getSnapshot().review!;}};
}
afterEach(()=>{vi.restoreAllMocks();});
describe("assessed module browser and own display lifecycle",()=>{
 it("requires explicit private note and eligible module before confirmation and sends one frozen intent",async()=>{
  const h=harness();await h.ready();expect(h.state.review(1,"COMPLETE")).toBe(false);expect(h.state.getSnapshot().error).toContain("note");
  h.state.edit("Synthetic note");expect(h.state.review(2,"COMPLETE")).toBe(false);const intent=h.review();h.state.edit("changed");
  await Promise.all([h.state.confirm(),h.state.confirm()]);expect(h.save).toHaveBeenCalledTimes(1);expect(h.save).toHaveBeenCalledWith(intent);expect(h.state.getSnapshot().pending).toBeNull();expect(h.state.getSnapshot().notice).toContain("saved");
 });
 it("keeps committed acknowledgement when current progress refresh fails",async()=>{
  const h=harness();await h.ready();h.review();h.read.mockRejectedValueOnce(new ModuleFailure(0,"Synthetic refresh failure"));await h.state.confirm();
  expect(h.state.getSnapshot()).toMatchObject({pending:null,stale:true,note:""});expect(h.state.getSnapshot().receipt).not.toBeNull();expect(h.state.getSnapshot().notice).toContain("was saved");expect(h.state.review(1,"COMPLETE")).toBe(false);
 });
 it("locks unknown saves, uses read-only recovery and retries only identical original intent",async()=>{
  const h=harness();await h.ready();const intent=h.review();h.save.mockRejectedValueOnce(new ModuleFailure(502,"Unknown save"));await h.state.confirm();
  expect(h.state.getSnapshot().pending).toEqual(intent);await h.state.select(id(3),"Other");await h.state.load();h.state.edit("new");await h.state.retryOriginal();expect(h.save).toHaveBeenCalledTimes(1);
  await h.state.recover();expect(h.operation).toHaveBeenCalledWith(intent);expect(h.state.getSnapshot().canRetry).toBe(true);
  await h.state.retryOriginal();expect(h.save).toHaveBeenCalledTimes(2);expect(h.save.mock.calls[1]?.[0]).toEqual(intent);expect(h.state.getSnapshot().pending).toBeNull();
 });
 it("recovers an original receipt without posting and rejects foreign target/version receipts",async()=>{
  const h=harness();await h.ready();const intent=h.review();h.save.mockRejectedValueOnce(new ModuleFailure(0,"Lost response"));await h.state.confirm();
  h.operation.mockResolvedValue(receipt(intent));await h.state.recover();expect(h.save).toHaveBeenCalledTimes(1);expect(h.state.getSnapshot().receipt).toEqual(receipt(intent));
  expect(()=>matchModuleReceipt({...receipt(intent),studentId:id(5)},intent)).toThrow();expect(()=>matchModuleReceipt({...receipt(intent),progress:{...receipt(intent).progress,version:9}},intent)).toThrow();
 });
 it("honors cooldown and retains safe note after a known conflict without reusing stale version",async()=>{
  const h=harness();await h.ready();h.review();h.save.mockRejectedValueOnce(new ModuleFailure(429,"Wait",3));await h.state.confirm();const count=h.read.mock.calls.length;
  await h.state.refresh();expect(h.read).toHaveBeenCalledTimes(count);expect(h.state.getSnapshot().note).toContain("Synthetic");h.advance(3001);await h.state.refresh();expect(h.read).toHaveBeenCalledTimes(count+1);
  h.review();h.save.mockRejectedValueOnce(new ModuleFailure(409,"Changed"));await h.state.confirm();expect(h.state.getSnapshot()).toMatchObject({pending:null,stale:true});expect(h.state.review(1,"COMPLETE")).toBe(false);
 });
 it("clears private Admin data and notes when the cookie identity changes before a privileged action",async()=>{
  const h=harness();await h.ready();h.review();h.identity.mockResolvedValue(id(101));await h.state.confirm();
  expect(h.save).not.toHaveBeenCalled();expect(h.state.getSnapshot()).toMatchObject({detail:null,page:null,note:"",review:null,pending:null,denied:true});
 });
 it("ignores old account replies and hides private assessment fields in the Student decoder",async()=>{
  const secret={id:id(50),module:1,version:2,action:"COMPLETE",recordedAt:"2026-11-15T01:00:00.000Z",note:"Private synthetic note",actorId:id(100)};
  const parsed=parseOwnModuleProgress({...ownPage(),history:[secret]},id(1));expect(JSON.stringify(parsed)).not.toContain("Private");expect(Object.keys(parsed.history[0]!)).not.toContain("actorId");
  expect(()=>parseOwnModuleProgress({...ownPage(),studentId:id(9)},id(1))).toThrow();expect(()=>parseAdminModuleProgress(detail(),id(9))).toThrow();
  let finish!:(value:StudentModuleProgressPage)=>void;const read=vi.fn().mockImplementation(()=>new Promise<StudentModuleProgressPage>(resolve=>{finish=resolve;}));const state=createOwnModuleState(read);
  state.setAccount(id(1));const loading=state.load();await Promise.resolve();state.setAccount(id(2));finish(ownPage());await loading;expect(state.getSnapshot().page).toBeNull();
 });
 it("preserves stale own progress on offline refresh and clears it for an expired session",async()=>{
  const read=vi.fn().mockResolvedValue(ownPage());const state=createOwnModuleState(read);state.setAccount(id(1));await state.load();
  read.mockRejectedValueOnce(new ApiClientError("NETWORK_ERROR"));await state.load(true);expect(state.getSnapshot()).toMatchObject({stale:true,loaded:true});expect(state.getSnapshot().page).not.toBeNull();
  read.mockRejectedValueOnce(new ApiClientError("UNAUTHENTICATED",401));await state.load(true);expect(state.getSnapshot().page).toBeNull();
 });
});
