import {describe,expect,it,vi} from "vitest";
vi.mock("expo-constants",()=>({default:{}}));vi.mock("expo-secure-store",()=>({}));
import type {ProfilePhotoAttempt,ProfilePhotoSaveReceipt} from "@oak/shared";
import {ApiClientError,createApiClient} from "../../../mobile/lib/api.js";
import {parsePhotoAttempt,parsePhotoSaveReceipt,createProfilePhotoClient} from "../../../mobile/lib/profile-photo-replacement-api.js";
import {createProfilePhotoEditorState} from "../../../mobile/features/profile/profile-photo-editor-state.js";

const op="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",photo="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const image={uri:"file:///synthetic.png",mimeType:"image/png" as const,extension:"png" as const,byteSize:5120,width:400,height:400};
const ready:ProfilePhotoAttempt={id:photo,operationId:op,version:2,state:"Ready",receipt:null};
const receipt:ProfilePhotoSaveReceipt={id:photo,operationId:op,version:3,savedAt:"2026-11-21T01:00:00.000Z"};
const saved:ProfilePhotoAttempt={...ready,state:"Saved",version:3,receipt};
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return{promise,resolve};}
function setup(extra:Parameters<typeof createProfilePhotoEditorState>[0]={}){
  const upload=vi.fn(async()=>ready),save=vi.fn(async()=>receipt),status=vi.fn(async()=>ready),cancel=vi.fn(async()=>({...ready,state:"Cancelled" as const,version:3}));
  const controller=createProfilePhotoEditorState({upload,save,status,cancel,newOperation:()=>op,...extra});controller.setAccount("alice");
  return{controller,upload,save,status,cancel};
}

describe("own photo replacement mobile contract and lifecycle",()=>{
  it("curates correlated responses and rejects wrong operations, photo IDs and incoherent receipts",()=>{
    expect(parsePhotoAttempt({...ready,objectKey:"private",userId:"foreign"},op)).toEqual(ready);
    expect(parsePhotoAttempt({...saved,version:4},op).receipt).toEqual(receipt);
    for(const value of [{...ready,operationId:photo},{...ready,version:1},{...ready,receipt},{...saved,receipt:null}]) expect(()=>parsePhotoAttempt(value,op)).toThrow();
    expect(()=>parsePhotoSaveReceipt({...receipt,id:op},op,photo)).toThrow();
  });
  it("keeps one upload, locks replacement selection and recovers the original lost Save result",async()=>{
    const waiting=deferred<ProfilePhotoAttempt>();const upload=vi.fn(()=>waiting.promise);
    const save=vi.fn(async()=>{throw new ApiClientError("TIMEOUT");});
    const {controller}=setup({upload,save,status:async()=>saved});
    controller.select(image);const first=controller.upload();expect(controller.upload()).toBe(first);
    expect(controller.select({...image,uri:"file:///other.png"})).toBe(false);
    waiting.resolve(ready);await first;expect(upload).toHaveBeenCalledTimes(1);
    await controller.save();expect(controller.getSnapshot()).toMatchObject({phase:"unknown",unknown:"save",image});
    expect(controller.select(image)).toBe(false);await controller.recover();
    expect(controller.getSnapshot()).toMatchObject({phase:"saved",receipt,image:null,unknown:null});
    expect(save).toHaveBeenCalledTimes(1);
  });
  it("retries the same unknown upload, cancels a known attempt and clears private state on account switch",async()=>{
    const upload=vi.fn().mockRejectedValueOnce(new ApiClientError("NETWORK_ERROR")).mockResolvedValue(ready);
    const {controller,cancel}=setup({upload});controller.select(image);await controller.upload();
    expect(controller.getSnapshot().unknown).toBe("upload");await controller.retryOriginal();
    expect(upload.mock.calls.map(row=>row[0])).toEqual([op,op]);await controller.cancel();
    expect(cancel).toHaveBeenCalledTimes(1);expect(controller.getSnapshot()).toMatchObject({phase:"idle",image:null});
    controller.select(image);controller.setAccount("bob");expect(controller.getSnapshot()).toMatchObject({phase:"idle",image:null,attempt:null});
  });
  it("discards a prior account's late upload and respects retry cooldown",async()=>{
    const waiting=deferred<ProfilePhotoAttempt>();const {controller}=setup({upload:()=>waiting.promise});
    controller.select(image);const pending=controller.upload();await Promise.resolve();controller.setAccount("bob");
    waiting.resolve(ready);await pending;expect(controller.getSnapshot()).toMatchObject({phase:"idle",image:null,attempt:null});
    let now=0;const limited=vi.fn(async()=>{throw new ApiClientError("RATE_LIMITED",429,"2");});
    const next=setup({upload:limited,now:()=>now}).controller;next.select(image);await next.upload();await next.upload();
    expect(limited).toHaveBeenCalledTimes(1);now=2001;await next.upload();expect(limited).toHaveBeenCalledTimes(2);
  });
  it("fences a local file read and a delayed token lookup before sending old photo bytes",async()=>{
    let current=true;const file=deferred<Blob>();const transport={request:vi.fn()};
    const client=createProfilePhotoClient({transport,readImage:()=>file.promise});
    const selected=client.upload(op,image,()=>current);current=false;file.resolve(new Blob(["x".repeat(5120)]));
    await expect(selected).rejects.toMatchObject({code:"STALE_REQUEST"});expect(transport.request).not.toHaveBeenCalled();
    current=true;const token=deferred<string|null>();const fetcher=vi.fn<typeof fetch>();
    const api=createApiClient({baseUrl:()=>"https://synthetic.example.test/api/v1",readToken:()=>token.promise,fetch:fetcher});
    const reject=vi.fn(async()=>{});api.setUnauthorizedHandler(()=>reject);
    const request=api.request("/student/profile/photo/upload","POST",undefined,true,{blob:new Blob(["x".repeat(5120)]),mimeType:"image/png",extension:"png",operationId:op,profilePhoto:true},false,()=>current);
    current=false;token.resolve(null);await expect(request).rejects.toMatchObject({code:"STALE_REQUEST"});expect(fetcher).not.toHaveBeenCalled();expect(reject).not.toHaveBeenCalled();
  });
  it("uses only the reviewed raw upload path and photo-operation header",async()=>{
    const fetcher=vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
    const api=createApiClient({baseUrl:()=>"https://synthetic.example.test/api/v1",readToken:async()=>"synthetic",fetch:fetcher});
    const binary={blob:new Blob(["x".repeat(5120)]),mimeType:"image/png" as const,extension:"png" as const,operationId:op,profilePhoto:true as const};
    await api.request("/student/profile/photo/upload","POST",undefined,true,binary);
    expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({"X-Photo-Operation-Id":op,Authorization:"Bearer synthetic"});
    expect(fetcher.mock.calls[0]?.[1]?.headers).not.toHaveProperty("X-Receipt-Operation-Id");
    await expect(api.request("/student/payment-receipts","POST",undefined,true,binary)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
