import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {once} from "node:events";
import {createHash} from "node:crypto";

// Process-local dummy settings prevent accidental use of a developer's private database.
process.env.NODE_ENV="production";
process.env.DATABASE_URL="postgresql://oak_api:artifact-only@127.0.0.1:1/oak_artifact?connection_limit=1";
delete process.env.DIRECT_URL;
delete process.env.OAK_OFFLINE;
delete process.env.REGISTRATION_EMAIL_TRANSPORT;

/** Validate compiled runtime imports, native modules and fixed assets without DB/email/migrations. */
async function check(){
 const shared=await import("@oak/shared");
 assert(import.meta.resolve("@oak/shared").endsWith("/packages/shared/dist/index.js"),"Compiled shared export required");
 assert.equal(shared.assessChurn({consecutiveAbsences:0,remainingSessions:6}).classification,"Low risk");
 const [{createApp},{initializePasswordService},{default:sharp}]=await Promise.all([
  import("../dist/app.js"),import("../dist/modules/auth/password.service.js"),import("sharp")
 ]);
 await initializePasswordService();
 const image=await sharp({create:{width:400,height:400,channels:3,background:"white"}}).png().toBuffer();
 assert.equal((await sharp(image).metadata()).width,400);
 await import("../dist/server.js");
 const {runEnrollmentReminderJob}=await import("../dist/workers/enrollment-reminders.js");assert.equal(typeof runEnrollmentReminderJob,"function");
 const versions=JSON.parse(await readFile(new URL("../../../config/payment-asset-versions.json",import.meta.url),"utf8"));
 const destination=JSON.parse(await readFile(new URL("../../../config/payment-destinations.json",import.meta.url),"utf8"));
 assert(["live","synthetic"].includes(destination.mode),"Payment destination config required");
 for(const [key,file] of [["gcash","gcash-qr.png"],["qrPh","qr-ph-qr.png"]]){
  const bytes=await readFile(new URL(`../../mobile/assets/payments/${file}`,import.meta.url));
  assert.equal(createHash("sha256").update(bytes).digest("hex"),versions[key],"Packaged payment asset mismatch");
 }
 const {readPaymentDestination}=await import("../dist/modules/enrollment/enrollment.destinations.js");
 if(destination.mode==="synthetic")assert.throws(()=>readPaymentDestination(),error=>error.code==="PAYMENT_DESTINATION_UNAVAILABLE");
 else assert.equal(readPaymentDestination().mode,"live");
 const runtime=createApp({production:true});const server=runtime.app.listen(0,"127.0.0.1");
 try{
  await once(server,"listening");const address=server.address();assert(address&&typeof address!=="string");
  const response=await fetch(`http://127.0.0.1:${address.port}/api/v1/health`,{signal:AbortSignal.timeout(5000)});
  assert.equal(response.status,200);assert.deepEqual(await response.json(),{status:"ok"});assert.equal(response.headers.get("cache-control"),"no-store");
 }finally{runtime.close();server.closeAllConnections();await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
 console.log("Compiled API/shared/worker imports, native modules, asset hashes and HTTP liveness passed. No database, email or migration used.");
 console.log("Production integration settings, Linux clean build and authenticated/database readiness remain separate gates.");
}
check().catch(error=>{console.error("Production artifact check failed:",error instanceof Error?error.message:"unknown failure");process.exitCode=1;});
