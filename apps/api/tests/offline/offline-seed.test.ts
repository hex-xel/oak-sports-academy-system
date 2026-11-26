import {afterEach,describe,expect,it,vi} from "vitest";
import type {PrismaClient} from "@prisma/client";
import {seedOfflineDemo} from "../../scripts/helpers/offline-demo-seed.js";
afterEach(()=>vi.unstubAllEnvs());
describe("offline demo seed target boundary",()=>{
 it("refuses non-offline and non-defense targets before database access",async()=>{
  const query=vi.fn();const client={$queryRaw:query} as unknown as PrismaClient;
  vi.stubEnv("NODE_ENV","development");vi.stubEnv("OAK_OFFLINE","0");vi.stubEnv("DIRECT_URL","postgresql://postgres:synthetic@127.0.0.1:55433/oak_defense");
  await expect(seedOfflineDemo(client)).rejects.toThrow("target refused");
  vi.stubEnv("OAK_OFFLINE","1");vi.stubEnv("DIRECT_URL","postgresql://postgres:synthetic@127.0.0.1:55432/oak_auth_test");
  await expect(seedOfflineDemo(client)).rejects.toThrow("target refused");expect(query).not.toHaveBeenCalled();
 });
 it("refuses an unmarked database before generating files or changing accounts",async()=>{
  vi.stubEnv("NODE_ENV","development");vi.stubEnv("OAK_OFFLINE","1");vi.stubEnv("DIRECT_URL","postgresql://postgres:synthetic@127.0.0.1:55433/oak_defense");
  const query=vi.fn().mockResolvedValue([{name:"wrong_marker"}]);const transaction=vi.fn();
  await expect(seedOfflineDemo({$queryRaw:query,$transaction:transaction} as unknown as PrismaClient)).rejects.toThrow("marker missing");
  expect(transaction).not.toHaveBeenCalled();
 });
});
