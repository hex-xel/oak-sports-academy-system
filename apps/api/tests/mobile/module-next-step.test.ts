import {describe,expect,it,vi} from "vitest";
vi.mock("expo-constants",()=>({default:{}}));vi.mock("expo-secure-store",()=>({}));
import {ApiClientError,createApiClient} from "../../../mobile/lib/api.js";
import {parseOwnModuleNextStep,matchModuleNextStep} from "../../../mobile/lib/module-next-step-api.js";
import {createModuleNextStepState} from "../../../mobile/features/training/module-next-step-state.js";
const studentId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",attemptId="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",operationId="cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const empty={studentId,attemptId,canChoose:true,version:0,choice:null};
const receipt={studentId,attemptId,operationId,choice:"repeat" as const,version:1,recordedAt:"2026-11-21T01:00:00.000Z"};
const intent={operationId,expectedVersion:0,choice:"repeat" as const,confirmed:true as const};
function setup(){
 const read=vi.fn().mockResolvedValue(empty),save=vi.fn().mockResolvedValue(receipt),operation=vi.fn().mockResolvedValue(null);
 const controller=createModuleNextStepState({read,save,operation},()=>operationId);
 controller.setContext(studentId,attemptId);return {controller,read,save,operation};
}
describe("own module next-step preference",()=>{
 it("binds identities and versions and strips authority",()=>{
  expect(parseOwnModuleNextStep({...empty,grantId:operationId},studentId,attemptId)).toEqual(empty);
  expect(()=>parseOwnModuleNextStep({...empty,version:1},studentId,attemptId)).toThrow();
  expect(()=>parseOwnModuleNextStep({...empty,studentId:attemptId},studentId,attemptId)).toThrow();
  expect(()=>matchModuleNextStep({...receipt,choice:"proceed"},studentId,attemptId,intent)).toThrow();
 });
 it("requires confirmation, coalesces saves and preserves success after refresh fails",async()=>{
  const {controller,read,save}=setup();await controller.load();expect(controller.review("repeat")).toBe(true);
  expect(save).not.toHaveBeenCalled();read.mockRejectedValueOnce(new ApiClientError("NETWORK_ERROR"));
  await Promise.all([controller.confirm(),controller.confirm()]);expect(save).toHaveBeenCalledTimes(1);
  expect(controller.getSnapshot()).toMatchObject({pending:null,stale:true,current:{choice:receipt}});
  expect(controller.getSnapshot().notice).toContain("was saved");
 });
 it("recovers unknown writes and retries only the frozen original after a missing receipt",async()=>{
  const {controller,save,operation}=setup();await controller.load();controller.review("repeat");
  save.mockRejectedValueOnce(new ApiClientError("TIMEOUT"));await controller.confirm();
  expect(controller.review("proceed")).toBe(false);await controller.retryOriginal();expect(save).toHaveBeenCalledTimes(1);
  await controller.recover();expect(operation).toHaveBeenCalledTimes(1);expect(controller.getSnapshot().canRetry).toBe(true);
  await controller.retryOriginal();expect(save.mock.calls[0]?.[2]).toEqual(intent);expect(save.mock.calls[1]?.[2]).toEqual(intent);
 });
 it("discards late account replies and clears private state on permission loss",async()=>{
  const {controller,read}=setup();let resolve!:(value:typeof empty)=>void;
  read.mockImplementationOnce(()=>new Promise<typeof empty>(done=>{resolve=done;}));const pending=controller.load();await Promise.resolve();
  controller.setContext(null,null);resolve(empty);await pending;expect(controller.getSnapshot().current).toBeNull();
  controller.setContext(studentId,attemptId);read.mockRejectedValueOnce(new ApiClientError("FORBIDDEN",403));await controller.load();
  expect(controller.getSnapshot()).toMatchObject({current:null,denied:true,pending:null});
 });
 it("allows only reviewed activity query paths",async()=>{
  const transport=vi.fn<typeof fetch>().mockImplementation(async()=>new Response("{}"));
  const client=createApiClient({baseUrl:()=>"https://synthetic.example.test/api/v1",fetch:transport,readToken:async()=>"synthetic"});
  await client.request(`/student/training/module-results/${attemptId}/choice?activity=background`,"GET");
  await client.request(`/student/training/module-choice-operations/${operationId}?activity=interactive`,"GET");
  await expect(client.request(`/student/training/module-results/${attemptId}/choice?activity=background&studentId=${studentId}`,"GET")).rejects.toMatchObject({code:"API_CONFIGURATION"});
  expect(transport).toHaveBeenCalledTimes(2);
 });
});
