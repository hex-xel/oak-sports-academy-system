import { describe,expect,it,vi } from "vitest";
vi.mock("expo-constants",()=>({default:{}}));vi.mock("expo-secure-store",()=>({}));
import { createApiClient } from "../../../mobile/lib/api.js";
import { createModuleProgressApi } from "../../../mobile/lib/module-progress-api.js";
const student="00000000-0000-4000-8000-000000000001",revision="00000000-0000-4000-8000-000000000002";
const instant="2026-11-15T01:00:00.000Z";
function response(){return {studentId:student,retrievedAt:instant,modules:[{module:1,version:2,state:"Completed",completedAt:instant},{module:2,version:1,state:"InProgress",completedAt:null}],
 history:[{id:revision,module:1,version:2,action:"COMPLETE",recordedAt:instant}],nextCursor:null};}
describe("own module adapter through real mobile transport allowlist",()=>{
 it("sends background, explicit refresh and bounded continuation without rejecting the progress URL locally",async()=>{
  const fetcher=vi.fn<typeof fetch>().mockImplementation(async()=>new Response(JSON.stringify(response()),{status:200}));
  const transport=createApiClient({baseUrl:()=>"https://synthetic.example.test/api/v1",fetch:fetcher,readToken:async()=>"synthetic"});const api=createModuleProgressApi(transport.request);
  const initial=await api.read(student);expect(initial.modules[0]?.state).toBe("Completed");await api.read(student,null,true);await api.read(student,revision,true);
  expect(fetcher.mock.calls.map(call=>call[0])).toEqual(["https://synthetic.example.test/api/v1/student/training/progress?limit=20","https://synthetic.example.test/api/v1/student/training/progress?limit=20&activity=interactive",`https://synthetic.example.test/api/v1/student/training/progress?limit=20&cursor=${revision}&activity=interactive`]);
  expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({Authorization:"Bearer synthetic"});
 });
 it("still refuses foreign identity, arbitrary keys and malformed continuation before dispatch",async()=>{
  const fetcher=vi.fn<typeof fetch>();const transport=createApiClient({baseUrl:()=>"https://synthetic.example.test/api/v1",fetch:fetcher,readToken:async()=>"synthetic"});
  for(const path of ["/student/training/progress?limit=20&userId=other","/student/training/progress?limit=20&limit=20","/student/training/progress?limit=100","/student/training/progress?limit=20&activity=unknown"]){await expect(transport.request(path,"GET")).rejects.toMatchObject({code:"API_CONFIGURATION"});}
  await expect(createModuleProgressApi(transport.request).read(student,"bad")).rejects.toMatchObject({code:"API_CONFIGURATION"});expect(fetcher).not.toHaveBeenCalled();
 });
});
