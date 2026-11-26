import {randomUUID} from "node:crypto";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {createLocalRegistrationStorage,readLocalSignedDocument} from "../../src/modules/documents/local-storage.js";
import type {ValidatedImage} from "../../src/modules/documents/image-validation.js";
const keys:string[]=[];
beforeEach(()=>{vi.stubEnv("OAK_OFFLINE","1");vi.stubEnv("NODE_ENV","development");vi.stubEnv("OFFLINE_STORAGE_KEY","a".repeat(64));});
afterEach(async()=>{for(const key of keys.splice(0))await createLocalRegistrationStorage().remove(key);vi.unstubAllEnvs();});
describe("private offline defense storage",()=>{
  it("refuses production and implicit offline fallback",()=>{
    vi.stubEnv("NODE_ENV","production");expect(()=>createLocalRegistrationStorage()).toThrow();
    vi.stubEnv("NODE_ENV","development");vi.stubEnv("OAK_OFFLINE","0");expect(()=>createLocalRegistrationStorage()).toThrow();
  });
  it("round trips bytes, refuses overwrite and traversal, and checks signed capabilities",async()=>{
    const storage=createLocalRegistrationStorage();const key=`${randomUUID()}/${randomUUID()}.png`;keys.push(key);
    const bytes=Buffer.alloc(6000,1);
    const image={bytes,byteSize:bytes.length,mimeType:"image/png"} as ValidatedImage;
    await storage.upload(key,image);
    await expect(storage.upload(key,image)).rejects.toThrow();
    await expect(storage.remove("../outside.png")).rejects.toThrow();
    expect((await storage.download!(key)).bytes).toEqual(bytes);
    const url=await storage.createSignedUrl!(key);const token=new URL(url).searchParams.get("token")!;
    expect((await readLocalSignedDocument(token)).bytes).toEqual(bytes);
    await expect(readLocalSignedDocument(token.slice(0,-1)+(token.endsWith("a")?"b":"a"))).rejects.toThrow();
    const now=vi.spyOn(Date,"now").mockReturnValue(Date.now()+61_000);
    try{await expect(readLocalSignedDocument(token)).rejects.toThrow();}finally{now.mockRestore();}
  });
});
