import {describe,expect,it,vi} from "vitest";
import {runProfilePhotoCleanupBatch,startProfilePhotoCleanup} from "../../src/modules/student-profile/profile-photo-cleanup.js";
import type {PrismaClient} from "@prisma/client";

const item={id:"synthetic-photo",objectKey:"synthetic-exact-reserved-key"};
describe("bounded profile photo cleanup worker",()=>{
  it("does not initialize storage for an empty queue or a disabled timer",async()=>{
    const storage=vi.fn();
    expect(await runProfilePhotoCleanupBatch({candidates:async()=>[],finish:vi.fn()},storage)).toEqual({cleaned:0,failed:0});
    expect(storage).not.toHaveBeenCalled();
    const previous=process.env.PROFILE_PHOTO_CLEANUP_ENABLED;delete process.env.PROFILE_PHOTO_CLEANUP_ENABLED;
    try{const query=vi.fn();startProfilePhotoCleanup({$queryRaw:query} as unknown as PrismaClient)();expect(query).not.toHaveBeenCalled();}
    finally{if(previous===undefined) delete process.env.PROFILE_PHOTO_CLEANUP_ENABLED;else process.env.PROFILE_PHOTO_CLEANUP_ENABLED=previous;}
  });
  it("acknowledges only after exact-key deletion and keeps uncertain acknowledgements retryable",async()=>{
    const events:string[]=[],finish=vi.fn(async()=>{events.push("finish");throw new Error("Lost DB acknowledgement");});
    const remove=vi.fn(async(key:string)=>{expect(key).toBe(item.objectKey);events.push("remove");});
    expect(await runProfilePhotoCleanupBatch({candidates:async()=>[item],finish},()=>({remove}))).toEqual({cleaned:0,failed:1});
    expect(events).toEqual(["remove","finish"]);
    expect(await runProfilePhotoCleanupBatch({candidates:async()=>[item],finish:async()=>true},()=>({remove}))).toEqual({cleaned:1,failed:0});
    expect(remove).toHaveBeenCalledTimes(2);
  });
  it("does not acknowledge provider failure and continues the bounded batch",async()=>{
    const finish=vi.fn(async()=>true),remove=vi.fn().mockRejectedValueOnce(new Error("Provider unavailable")).mockResolvedValue(undefined);
    expect(await runProfilePhotoCleanupBatch({candidates:async()=>[item,{...item,id:"second"}],finish},()=>({remove}))).toEqual({cleaned:1,failed:1});
    expect(finish).toHaveBeenCalledTimes(1);expect(finish).toHaveBeenCalledWith({...item,id:"second"});
    await expect(runProfilePhotoCleanupBatch({candidates:async()=>Array.from({length:26},()=>item),finish},()=>({remove}))).rejects.toThrow("bound");
  });
});
