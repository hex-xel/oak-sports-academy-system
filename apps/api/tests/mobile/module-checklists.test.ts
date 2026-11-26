import {describe,expect,it,vi} from "vitest";
vi.mock("expo-constants",()=>({default:{}}));vi.mock("expo-secure-store",()=>({}));
import {moduleEvaluationGuidance} from "@oak/shared";
import {ApiClientError,createApiClient} from "../../../mobile/lib/api.js";
import {parseModuleChecklists} from "../../../mobile/lib/module-checklists-api.js";
import {createModuleChecklistState} from "../../../mobile/features/training/module-checklist-state.js";
import {hasUnreadNotifications,parseSeenNotifications} from "../../../mobile/features/notifications/unread-state.js";
const alice="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",bob="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const newest="cccccccc-cccc-4ccc-8ccc-cccccccccccc",older="dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const date="2026-11-21T01:00:00.000Z",oldDate="2026-11-20T01:00:00.000Z";
const item={id:newest,module:1,attempt:1,checklistVersion:"historical-v1",checklist:[{id:"punches",label:"Saved curriculum label"}],
  demonstratedCriterionIds:[],result:"Passed",remarks:null,recordedAt:date,guidance:moduleEvaluationGuidance(1,"Passed")};
const page={studentId:alice,retrievedAt:"2026-11-21T02:00:00.000Z",items:[item],nextCursor:null};

describe("own saved module result mobile contract and lifecycle",()=>{
  it("permits only the reviewed own feed query shape in the mobile transport",async()=>{
    const transport=vi.fn<typeof fetch>().mockImplementation(async()=>new Response("{}"));
    const client=createApiClient({baseUrl:()=>"https://synthetic.example.test/api/v1",fetch:transport,readToken:async()=>"synthetic"});
    await client.request("/student/training/module-results?limit=20&activity=background","GET");
    await client.request(`/student/training/module-results?limit=20&activity=interactive&cursor=${newest}`,"GET");
    for(const suffix of ["&studentId=other","&limit=999","&activity=interactive","&cursor=bad"]){
      await expect(client.request(`/student/training/module-results?limit=20&activity=background${suffix}`,"GET")).rejects.toMatchObject({code:"API_CONFIGURATION"});
    }
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it("retains historical curriculum and explicit results without a count threshold, stripping private authority",()=>{
    const parsed=parseModuleChecklists({...page,actorId:bob,items:[{...item,operationId:bob,attendance:[bob]}]},alice);
    expect(parsed).toEqual(page);
    expect(parsed.items[0]?.guidance.recommendedAction).toBe("proceed");
    expect(parseModuleChecklists({...page,items:[{...item,demonstratedCriterionIds:["punches"],result:"Needs improvement",
      guidance:moduleEvaluationGuidance(1,"Needs improvement")}]},alice).items[0]?.result).toBe("Needs improvement");
  });
  it("rejects foreign, duplicated, malformed or inconsistent result/guidance/cursor payloads",()=>{
    for(const patch of [{studentId:bob},{items:[item,item]},{nextCursor:older},{items:[{...item,result:"Failed"}]},
      {items:[{...item,module:4}]},{items:[{...item,demonstratedCriterionIds:["unknown"]}]},
      {items:[{...item,demonstratedCriterionIds:["punches","punches"]}]},{items:[{...item,guidance:moduleEvaluationGuidance(2,"Passed")}]},
      {items:[{...item,recordedAt:"2026-11-22T01:00:00.000Z"}]},{items:[{...item,checklist:[item.checklist[0],item.checklist[0]]}]}]){
      expect(()=>parseModuleChecklists({...page,...patch},alice)).toThrow();
    }
  });
  it("discards a late previous-account response and clears private data on sign-out",async()=>{
    let finish:((value:unknown)=>void)|undefined;
    const state=createModuleChecklistState(()=>new Promise(resolve=>{finish=resolve;}));
    state.setAccount(alice);const pending=state.load();await Promise.resolve();
    state.setAccount(bob);finish?.(page);await pending;expect(state.getSnapshot().page).toBeNull();
    state.setAccount(null);expect(state.getSnapshot()).toEqual({page:null,busy:false,error:null,retryAt:0});
  });
  it("coalesces requests, preserves last good results after failure and recovers explicitly",async()=>{
    let fail=false,calls=0;
    const state=createModuleChecklistState(()=>{calls++;if(fail) throw new ApiClientError("TIMEOUT");return Promise.resolve(page);});
    state.setAccount(alice);const first=state.load();expect(state.load()).toBe(first);await first;
    fail=true;await state.load(true);expect(state.getSnapshot()).toMatchObject({page,error:"Loading evaluation results timed out. Please retry.",busy:false});
    fail=false;await state.load(true);expect(state.getSnapshot()).toMatchObject({page,error:null});expect(calls).toBe(3);
  });
  it("merges only strictly older own pages without duplicate results",async()=>{
    const state=createModuleChecklistState(async(_account,_current,_interactive,cursor)=>cursor
      ? {...page,items:[{...item,id:older,recordedAt:oldDate}],nextCursor:null} : {...page,nextCursor:newest});
    state.setAccount(alice);await state.load();await state.load(true,true);
    expect(state.getSnapshot().page?.items.map(row=>row.id)).toEqual([newest,older]);
  });
  it("clears results on access denial and respects a rate-limit retry interval",async()=>{
    let status=0,calls=0;
    const state=createModuleChecklistState(async()=>{calls++;if(status) throw new ApiClientError("INVALID_RESPONSE",status,"60");return page;});
    state.setAccount(alice);await state.load();status=429;await state.load(true);await state.load(true);expect(calls).toBe(2);
    expect(state.getSnapshot().retryAt).toBeGreaterThan(Date.now());
    state.setAccount(alice);status=403;await state.load();expect(state.getSnapshot().page).toBeNull();
  });
  it("keeps checklist results unread independently from all existing notification categories",()=>{
    const latest={Payment:100,Training:100,Belt:100,Evaluation:100,Checklist:100};
    expect(hasUnreadNotifications(latest,{Payment:100,Training:100,Belt:100,Evaluation:100})).toBe(true);
    expect(hasUnreadNotifications(latest,latest)).toBe(false);
    expect(parseSeenNotifications('{"Checklist":100,"Training":100}')).toEqual({Checklist:100,Training:100});
  });
});
