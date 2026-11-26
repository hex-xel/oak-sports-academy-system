import {describe,expect,it,vi} from "vitest";
vi.mock("expo-constants",()=>({default:{}}));vi.mock("expo-secure-store",()=>({}));
import {ApiClientError,createApiClient} from "../../../mobile/lib/api.js";
import {parseStudentBeltRecord,initialBeltNotifications} from "../../../mobile/lib/belts-api.js";
import {createBeltState} from "../../../mobile/features/profile/belt-state.js";
const alice="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",bob="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",award="cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const date="2026-11-21T01:00:00.000Z";
const empty={studentId:alice,currentBelt:null,initialWhiteBelt:null,promotion:null};
const white={...empty,currentBelt:"White Belt",initialWhiteBelt:{id:award,awardedAt:date}};
describe("own recorded belt and initial-award notification contract",()=>{
  it("does not invent legacy awards and projects exactly one persisted initial event",()=>{
    expect(initialBeltNotifications(parseStudentBeltRecord(empty,alice))).toEqual([]);
    const record=parseStudentBeltRecord({...white,paymentId:"private",initialWhiteBelt:{...white.initialWhiteBelt,actorId:"private"}},alice);
    expect(record).toEqual(white);expect(initialBeltNotifications(record)).toEqual([{id:award,createdAt:date,kind:"WhiteBeltAwarded"}]);
  });
  it("preserves a higher recorded belt with or without a legacy initial event",()=>{
    const promotion={id:bob,toBelt:"Yellow Belt",promotedAt:date};
    expect(parseStudentBeltRecord({...white,currentBelt:"Yellow Belt",promotion},alice).currentBelt).toBe("Yellow Belt");
    expect(initialBeltNotifications(parseStudentBeltRecord({...empty,currentBelt:"Yellow Belt",promotion},alice))).toEqual([]);
  });
  it("rejects foreign, fabricated, missing and malformed belt records",()=>{
    for(const raw of [{...white,studentId:bob},{...empty,currentBelt:"White Belt"},{...white,currentBelt:null},
      {...white,initialWhiteBelt:{id:award,awardedAt:"2026-02-30T00:00:00.000Z"}},
      {...white,initialWhiteBelt:undefined},{...white,currentBelt:"Black Belt"},
      {...white,currentBelt:"Yellow Belt",promotion:{id:award,toBelt:"Yellow Belt",promotedAt:date}}]){
      expect(()=>parseStudentBeltRecord(raw,alice)).toThrow(ApiClientError);
    }
  });
  it("coalesces reads, discards another account's late result and clears on sign-out",async()=>{
    let resolve!:(value:unknown)=>void;
    const load=vi.fn(()=>new Promise<unknown>(done=>{resolve=done;})),controller=createBeltState(load);
    controller.setAccount(alice);const first=controller.load();expect(controller.load()).toBe(first);await Promise.resolve();
    controller.setAccount(bob);resolve(white);await first;expect(controller.getSnapshot().record).toBeNull();
    controller.setAccount(null);expect(controller.getSnapshot()).toMatchObject({record:null,busy:false,error:null});
  });
  it("retains a prior record on recoverable failure, clears on denial and permits synchronous-failure retry",async()=>{
    const load=vi.fn().mockResolvedValueOnce(white).mockRejectedValueOnce(new ApiClientError("NETWORK_ERROR"))
      .mockRejectedValueOnce(new ApiClientError("FORBIDDEN",403)).mockImplementationOnce(()=>{throw new Error("Synthetic configuration failure");}).mockResolvedValueOnce(empty);
    const controller=createBeltState(load);controller.setAccount(alice);await controller.load();await controller.load();
    expect(controller.getSnapshot()).toMatchObject({record:white,error:expect.any(String)});
    await controller.load();expect(controller.getSnapshot().record).toBeNull();
    await controller.load();await controller.load();expect(controller.getSnapshot()).toMatchObject({record:empty,busy:false,error:null});
  });
  it("respects cooldown and uses a fixed authenticated endpoint without foreign query selectors",async()=>{
    vi.useFakeTimers();
    try{
      const load=vi.fn().mockRejectedValueOnce(new ApiClientError("RATE_LIMITED",429,"2")).mockResolvedValue(empty);
      const controller=createBeltState(load);controller.setAccount(alice);await controller.load();await controller.load();expect(load).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2000);await controller.load();expect(load).toHaveBeenCalledTimes(2);
    }finally{vi.useRealTimers();}
    const transport=vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(empty),{headers:{"Content-Type":"application/json"}}));
    const api=createApiClient({baseUrl:()=>"https://synthetic.example.test/api/v1",fetch:transport,readToken:async()=>"synthetic"});
    await api.request("/student/profile/belts","GET");
    expect(transport).toHaveBeenCalledWith("https://synthetic.example.test/api/v1/student/profile/belts",expect.objectContaining({headers:expect.objectContaining({Authorization:"Bearer synthetic"})}));
    await expect(api.request(`/student/profile/belts?studentId=${bob}`,"GET")).rejects.toMatchObject({code:"API_CONFIGURATION"});
  });
});
