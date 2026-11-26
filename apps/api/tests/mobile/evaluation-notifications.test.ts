import {afterEach,describe,expect,it,vi} from "vitest";
vi.mock("expo-constants",()=>({default:{}}));vi.mock("expo-secure-store",()=>({}));
import {ApiClientError,createApiClient} from "../../../mobile/lib/api.js";
import {parseEvaluationChanges} from "../../../mobile/lib/evaluation-changes-api.js";
import {createEvaluationChangeState} from "../../../mobile/features/notifications/evaluation-change-state.js";
const alice="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",bob="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const snapshot=(version=2)=>({startsAt:"2026-11-25T01:00:00.000Z",endsAt:"2026-11-25T02:00:00.000Z",coachName:"Synthetic Coach",areaName:"Synthetic Area",status:"PUBLISHED",version});
const event=(kind="Assigned",id=alice)=>({id,sessionId:alice,kind,before:kind==="Assigned" ? null : snapshot(1),
  after:{...snapshot(),status:kind==="Cancelled" ? "CANCELLED" : "PUBLISHED"},reason:kind==="Assigned" ? null : "Synthetic change",createdAt:"2026-11-20T01:00:00.000Z"});
const page=(items:unknown[]=[],nextCursor:string|null=null)=>({studentId:alice,items,nextCursor});
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});
describe("own evaluation notification history",()=>{
  it("accepts four distinct recorded transitions while discarding private extras",()=>{
    for(const kind of ["Assigned","Changed","Removed","Cancelled"]){
      const parsed=parseEvaluationChanges(page([{...event(kind),privateRoster:[bob],after:{...event(kind).after,applicationId:bob}}]),alice);
      expect(parsed.items[0]?.kind).toBe(kind);expect(JSON.stringify(parsed)).not.toContain(bob);
    }
  });
  it("rejects foreign owners and malformed transitions, reasons and page ordering",()=>{
    expect(()=>parseEvaluationChanges({...page(),studentId:bob},alice)).toThrow();
    for(const patch of [{kind:"UNKNOWN"},{before:snapshot()},{after:{...snapshot(),status:"DRAFT"}},{reason:""}]){
      expect(()=>parseEvaluationChanges(page([{...event(),...patch}]),alice)).toThrow();
    }
    expect(()=>parseEvaluationChanges(page([{...event("Changed"),reason:null}]),alice)).toThrow();
    expect(()=>parseEvaluationChanges(page([event(),event()]),alice)).toThrow();
    expect(()=>parseEvaluationChanges(page([event(),event("Assigned",bob)]),alice)).toThrow();
    expect(()=>parseEvaluationChanges(page([event()],bob),alice)).toThrow();
  });
  it("discards late replies after sign-out/account switches and retries synchronous transport failures",async()=>{
    let finish!:(value:unknown)=>void; const pending=new Promise(resolve=>{finish=resolve;});
    const loader=vi.fn().mockReturnValueOnce(pending).mockImplementationOnce(()=>{throw new Error("Synthetic transport failure");}).mockResolvedValueOnce({...page(),studentId:bob});
    const state=createEvaluationChangeState(loader);state.setAccount(alice);const old=state.load();await Promise.resolve();
    state.setAccount(bob);await state.load();expect(state.getSnapshot().busy).toBe(false);expect(state.getSnapshot().error).toBeTruthy();
    await state.load();finish(page([event()]));await old;expect(state.getSnapshot().page?.studentId).toBe(bob);
    state.setAccount(null);expect(state.getSnapshot().page).toBeNull();
  });
  it("preserves immutable loaded notices while paging, blocks Retry-After and clears denied data",async()=>{
    vi.useFakeTimers();
    const loader=vi.fn().mockResolvedValueOnce(page([event("Assigned",bob)],bob))
      .mockResolvedValueOnce(page([{...event("Changed"),createdAt:"2026-11-19T01:00:00.000Z"}]))
      .mockRejectedValueOnce(new ApiClientError("RATE_LIMITED",429,"3")).mockRejectedValueOnce(new ApiClientError("FORBIDDEN",403));
    const state=createEvaluationChangeState(loader);state.setAccount(alice);await state.load();await state.load(true,true);
    expect(state.getSnapshot().page?.items).toHaveLength(2);await state.load(true);await state.load(true);expect(loader).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(3001);await state.load(true);expect(state.getSnapshot().page).toBeNull();
  });
  it("rejects foreign-owner and duplicate cursor query parameters before transport",async()=>{
    const transport=vi.fn<typeof fetch>().mockImplementation(async()=>new Response("{}",{status:200}));
    const client=createApiClient({baseUrl:()=>"https://synthetic.example.test/api/v1",fetch:transport,readToken:async()=>"synthetic"});
    const path=`/student/module-3/schedule/changes?limit=20&cursor=${alice}`;
    await client.request(`${path}&activity=interactive`,"GET");
    for(const value of [`${path}&studentId=${bob}`,`${path}&cursor=${bob}`,`${path}#foreign`])await expect(client.request(value,"GET")).rejects.toMatchObject({code:"API_CONFIGURATION"});
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("refuses overlapping history pages without discarding the first page",async()=>{
    const first=page([event("Assigned",bob)],bob);
    const loader=vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(page([event("Assigned",bob)],null));
    const state=createEvaluationChangeState(loader);state.setAccount(alice);await state.load();await state.load(true,true);
    expect(state.getSnapshot().error).toBeTruthy();expect(state.getSnapshot().page?.items.map(item=>item.id)).toEqual([bob]);
  });
});
