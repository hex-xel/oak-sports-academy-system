import { describe,it,expect,vi } from "vitest";
vi.mock("expo-constants",()=>({default:{}}));vi.mock("expo-secure-store",()=>({}));
import { createApiClient } from "../../../mobile/lib/api.js";
import { createRenewalApi,parseRenewalProgress,parseRenewalReceipt } from "../../../mobile/lib/renewal-api.js";
import { ids,renewalFixtures } from "./renewal-fixtures.js";
describe("renewal gateway through real mobile transport",()=>{
 it("accepts repeat Module 1 only with explicit coherent server hints while preserving completed progress",()=>{
  const f=renewalFixtures(),modules=f.progress.modules.map(item=>item.module===1 ? {...item,version:2,state:"Completed",completedAt:f.progress.retrievedAt} : item);
  const value={...f.progress,modules,repeatModule1Available:true};
  expect(parseRenewalProgress(value,ids.user)).toMatchObject({repeatModule1Available:true,offers:[{code:"MODULE_1_GROUP_RENEWAL"}]});
  expect(()=>parseRenewalProgress({...value,repeatModule1Available:false},ids.user)).toThrow();
  expect(()=>parseRenewalProgress({...value,modules:f.progress.modules},ids.user)).toThrow();
 });
 it("accepts Regular and Elite Module 3 transition hints with completed prerequisites and rejects forged eligibility",()=>{
  const f=renewalFixtures(),group={...f.progress.offers[0]!,code:"EXPERIENCED_GROUP_RENEWAL"};
  const value={...f.progress,regularTransitionAvailable:true,modules:f.progress.modules.map(item=>({...item,version:2,state:"Completed",completedAt:f.progress.retrievedAt})),offers:[group]};
  expect(parseRenewalProgress(value,ids.user)).toMatchObject({regularTransitionAvailable:true,offers:[{code:"EXPERIENCED_GROUP_RENEWAL"}]});
  expect(()=>parseRenewalProgress({...value,modules:f.progress.modules},ids.user)).toThrow();
  expect(parseRenewalProgress({...value,offers:[group,{...group,id:ids.receipt,code:"EXPERIENCED_ELITE_RENEWAL"}]},ids.user).offers.map(item=>item.code)).toEqual(["EXPERIENCED_GROUP_RENEWAL","EXPERIENCED_ELITE_RENEWAL"]);
  expect(()=>parseRenewalProgress({...value,regularTransitionAvailable:false,offers:[{...group,code:"EXPERIENCED_ELITE_RENEWAL"}]},ids.user)).toThrow();
  expect(()=>parseRenewalProgress({...value,regularTransitionAvailable:"yes"},ids.user)).toThrow();
 });
 it("accepts both Experienced renewal choices while rejecting Elite on a White Belt package and duplicate options",()=>{
  const f=renewalFixtures();const group={...f.progress.offers[0]!,code:"EXPERIENCED_GROUP_RENEWAL"};const elite={...group,id:ids.receipt,code:"EXPERIENCED_ELITE_RENEWAL"};
  const progress={...f.progress,currentPackage:{...f.progress.currentPackage!,module:null,program:"mixed"},modules:[],offers:[group,elite]};
  expect(parseRenewalProgress(progress,ids.user).offers.map(o=>o.code)).toEqual([group.code,elite.code]);
  expect(()=>parseRenewalProgress({...f.progress,offers:[elite]},ids.user)).toThrow();
  expect(()=>parseRenewalProgress({...progress,offers:[elite,elite]},ids.user)).toThrow();
 });
 it("validates an owned Elite quote against the exact selected offer/program and refuses module-shaped Elite data",async()=>{
  const f=renewalFixtures(),elite={...f.quote,module:null,program:"poomsae",offer:{...f.quote.offer,code:"EXPERIENCED_ELITE_RENEWAL"}};
  const request=vi.fn().mockResolvedValue({studentId:ids.user,checkout:elite});const api=createRenewalApi(request);
  const input={...f.choices,operationId:ids.operation,program:"poomsae" as const};
  expect(await api.checkout(ids.user,input)).toMatchObject({module:null,program:"poomsae",offer:{code:"EXPERIENCED_ELITE_RENEWAL"}});
  request.mockResolvedValueOnce({studentId:ids.user,checkout:{...elite,module:1,program:null}});
  await expect(api.checkout(ids.user,input)).rejects.toMatchObject({code:"INVALID_RESPONSE"});
 });
 it("admits only reviewed own eligibility/history queries and validates identity/balances",async()=>{
  const f=renewalFixtures(),fetcher=vi.fn<typeof fetch>().mockImplementation(async url=>new Response(JSON.stringify(String(url).includes("payments?")?{studentId:ids.user,items:[f.payment],nextCursor:null}:f.progress)));
  const transport=createApiClient({baseUrl:()=>"https://synthetic.example.test/api/v1",readToken:async()=>"synthetic",fetch:fetcher}),gateway=createRenewalApi(transport.request);
  await gateway.read(ids.user);await gateway.read(ids.user,true);expect((await gateway.history(ids.user)).items[0]?.id).toBe(ids.payment);
  expect(fetcher.mock.calls[1]?.[0]).toBe("https://synthetic.example.test/api/v1/student/renewals/eligibility?activity=interactive");
  for(const path of ["/student/renewals/payments?limit=20&userId=other","/student/renewals/eligibility?userId=other","/student/renewals/payments?limit=100"]){await expect(transport.request(path,"GET")).rejects.toMatchObject({code:"API_CONFIGURATION"});}
  expect(()=>parseRenewalProgress(f.progress,ids.payment)).toThrow();expect(()=>parseRenewalProgress({...f.progress,currentPackage:{...f.progress.currentPackage,totalSessions:11}},ids.user)).toThrow();
 });
 it("checks quote/payment source against original intent and rejects false Ready/foreign receipt metadata",async()=>{
  const f=renewalFixtures(),request=vi.fn().mockResolvedValue({studentId:ids.user,checkout:f.quote}),gateway=createRenewalApi(request);
  expect((await gateway.checkout(ids.user,{...f.choices,operationId:ids.operation})).module).toBe(1);
  request.mockResolvedValue({studentId:ids.user,payment:{...f.payment,receiptId:ids.pack}});
  await expect(gateway.submit(ids.user,{...f.claim,checkoutId:ids.quote,operationId:ids.operation})).rejects.toMatchObject({code:"INVALID_RESPONSE"});
  expect(()=>parseRenewalReceipt({id:ids.receipt,checkoutId:ids.quote,state:"Uploading",usable:true,mimeType:"image/png",createdAt:f.quote.createdAt,retryAfterSeconds:0},ids.quote)).toThrow();
 });
 it("supports only exact checkout-bound authenticated renewal binary POST and preserves the first-upload route",async()=>{
  // Each HTTP call owns a fresh body; Response.json() consumes its stream once.
  const fetcher=vi.fn<typeof fetch>().mockImplementation(async()=>new Response(JSON.stringify({state:"Ready",receiptId:ids.receipt}))),transport=createApiClient({baseUrl:()=>"https://synthetic.example.test/api/v1",readToken:async()=>"synthetic",fetch:fetcher});
  const binary={blob:new Blob([new Uint8Array(5120)]),mimeType:"image/png" as const,extension:"png" as const,operationId:ids.operation,checkoutId:ids.quote,renewal:true};
  await transport.request(`/student/renewals/${ids.quote}/receipt`,"POST",undefined,true,binary);
  expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({Authorization:"Bearer synthetic","X-Receipt-Operation-Id":ids.operation});
  await expect(transport.request(`/student/renewals/${ids.payment}/receipt`,"POST",undefined,true,binary)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  await expect(transport.request(`/student/renewals/${ids.quote}/receipt`,"POST",{},true,binary)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  await transport.request("/student/payment-receipts","PUT",undefined,true,{...binary,renewal:false});expect(fetcher).toHaveBeenCalledTimes(2);
 });
});
