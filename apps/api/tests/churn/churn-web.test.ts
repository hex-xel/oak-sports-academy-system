import {describe,it,expect,vi,afterEach} from "vitest";
import {NextRequest} from "next/server.js";
import {proxyChurn} from "../../../web/src/lib/churn-proxy.js";
const token="c".repeat(64);
function request(method="GET",body?:string,origin="http://localhost:3000"){return new NextRequest("http://localhost:3000/api/admin/churn",{method,headers:{cookie:`oak_admin_session=${token}`,origin,"Content-Type":"application/json"},...(body===undefined?{}:{body})});}
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});
describe("Admin churn BFF boundary",()=>{
 it("refuses cross-origin writes and arbitrary upstream selectors",async()=>{
  const fetch=vi.fn();vi.stubGlobal("fetch",fetch);
  expect((await proxyChurn(request("POST","{}","https://foreign.example"),["SYN-001"])).status).toBe(403);
  expect((await proxyChurn(request(),["users"])).status).toBe(400);expect(fetch).not.toHaveBeenCalled();
 });
 it("bounds JSON and never turns an uncertain write into a successful response",async()=>{
  expect((await proxyChurn(request("POST",JSON.stringify({note:"a".repeat(9000)})),["SYN-001"])).status).toBe(413);
  vi.stubEnv("API_INTERNAL_URL","http://localhost:4000");vi.stubGlobal("fetch",vi.fn().mockRejectedValue(new Error("offline")));
  const result=await proxyChurn(request("POST","{}"),["SYN-001"]);expect(result.status).toBe(502);expect((await result.json()).message).toContain("unknown");
 });
});
