import { afterEach,describe,expect,it,vi } from "vitest";
import { NextRequest } from "next/server.js";
import { proxyModules } from "../../../web/src/lib/module-progress-proxy.js";
const id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",token="c".repeat(64);
function incoming(path:string,method="GET",body?:string,origin="http://localhost:3000"){return new NextRequest(`http://localhost:3000/api/admin/training/${path}`,{method,headers:{cookie:`oak_admin_session=${token}`,origin,"Content-Type":"application/json"},...(body===undefined?{}:{body})});}
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});
describe("fixed assessed module BFF",()=>{
 it("allows only appointment checklist activity reads and same-origin confirmed writes",async()=>{
  vi.stubEnv("API_INTERNAL_URL","http://127.0.0.1:4000");const fetcher=vi.fn().mockImplementation(async()=>new Response("{}"));vi.stubGlobal("fetch",fetcher);
  const path=`students/${id}/module-3-results`,parts=["students",id,"module-3-results"];
  expect((await proxyModules(incoming(`${path}?activity=background`),parts)).status).toBe(200);
  expect((await proxyModules(incoming(path,"POST","{}"),parts)).status).toBe(200);
  for(const query of ["studentId=foreign","limit=20","activity=background&activity=interactive"]){expect((await proxyModules(incoming(`${path}?${query}`),parts)).status).toBe(400);}
  expect((await proxyModules(incoming(path,"POST","{}","https://other.test"),parts)).status).toBe(403);
  expect(fetcher).toHaveBeenCalledTimes(2);
 });
 it("allows only the fixed checklist read/save/recovery routes and strict query keys",async()=>{
  vi.stubEnv("API_INTERNAL_URL","http://127.0.0.1:4000");const fetcher=vi.fn().mockImplementation(async()=>new Response("{}",{status:200}));vi.stubGlobal("fetch",fetcher);
  const path=`students/${id}/module-results`,parts=["students",id,"module-results"];
  expect((await proxyModules(incoming(`${path}?limit=20&activity=background`),parts)).status).toBe(200);
  expect((await proxyModules(incoming(path,"POST","{}"),parts)).status).toBe(200);
  expect((await proxyModules(incoming(`module-result-operations/${id}`),["module-result-operations",id])).status).toBe(200);
  expect((await proxyModules(incoming(`${path}?studentId=foreign`),parts)).status).toBe(400);
  expect((await proxyModules(incoming(path,"POST","{}","https://other.test"),parts)).status).toBe(403);
  expect((await proxyModules(incoming(`module-result-operations/${id}`,"POST","{}"),["module-result-operations",id])).status).toBe(400);
  expect(fetcher).toHaveBeenCalledTimes(3);
 });
 it("maps original recovery to fixed renewals path with server cookie and no-store",async()=>{
  vi.stubEnv("API_INTERNAL_URL","http://127.0.0.1:4000");const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({found:false}),{status:200}));vi.stubGlobal("fetch",fetcher);
  const response=await proxyModules(incoming(`module-operations/${id}`),["module-operations",id]);expect(response.status).toBe(200);expect(response.headers.get("cache-control")).toBe("no-store");
  expect(fetcher.mock.calls[0]?.[0]).toBe(`http://127.0.0.1:4000/api/v1/admin/training/module-operations/${id}`);expect(fetcher.mock.calls[0]?.[1].headers.Authorization).toBe(`Bearer ${token}`);expect(fetcher).toHaveBeenCalledTimes(1);
 });
 it("blocks cross-origin, foreign paths and query authority before upstream dispatch",async()=>{
  const fetcher=vi.fn();vi.stubGlobal("fetch",fetcher);const path=`students/${id}/modules/1/completion`,parts=["students",id,"modules","1","completion"];
  expect((await proxyModules(incoming(path,"POST","{}","https://other.test"),parts)).status).toBe(403);
  expect((await proxyModules(incoming("students?studentId=x"),["students"])).status).toBe(400);
  expect((await proxyModules(incoming(`students/${id}/modules/3/completion`,"POST","{}"),["students",id,"modules","3","completion"])).status).toBe(400);
  expect((await proxyModules(incoming("students?limit=1&limit=2"),["students"])).status).toBe(400);expect(fetcher).not.toHaveBeenCalled();
 });
 it("bounds actual streamed JSON and does not retry an ambiguous save",async()=>{
  const fetcher=vi.fn().mockRejectedValue(new Error("synthetic transport"));vi.stubGlobal("fetch",fetcher);vi.stubEnv("API_INTERNAL_URL","http://127.0.0.1:4000");
  const path=`students/${id}/modules/1/completion`,parts=["students",id,"modules","1","completion"];
  expect((await proxyModules(incoming(path,"POST",JSON.stringify({note:"x".repeat(5000)})),parts)).status).toBe(413);expect(fetcher).not.toHaveBeenCalled();
  const result=await proxyModules(incoming(path,"POST","{}"),parts);expect(result.status).toBe(502);expect(fetcher).toHaveBeenCalledTimes(1);expect(await result.text()).not.toContain("synthetic transport");
 });
});
