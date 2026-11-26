import {randomUUID} from "node:crypto";
import {existsSync,mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {loadEnvFile} from "node:process";
import {hashPassword} from "../src/modules/auth/password.service.js";
import {registrationDevelopmentUrl} from "./helpers/registration-development-target.js";

// Owner-run private SQL generator only. No database connections or existing-account adoption.
try {
  if(process.argv.length!==2||process.env.NODE_ENV==="production")throw new Error();
  for(const name of [".env",".env.seed"]){const path=new URL(`../${name}`,import.meta.url);if(existsSync(path))loadEnvFile(path);}
  if(process.env.NODE_ENV!=="development")throw new Error();
  registrationDevelopmentUrl(process.env.DIRECT_URL,"postgres");
  const adminId=process.env.TRAINING_FIXTURE_ADMIN_ID;
  if(!adminId||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(adminId))throw new Error();
  const folder=new URL("../../../output/private-walkthrough-fixtures/",import.meta.url);
  const target=new URL("seed-module3-evaluation.sql",folder);
  if(existsSync(target))throw new Error();
  const batch=randomUUID().slice(0,8),password="12345aA_";
  const students=await Promise.all(["a","b","c"].map(async letter=>({id:randomUUID(),applicationId:randomUUID(),profileId:randomUUID(),checkoutId:randomUUID(),paymentId:randomUUID(),
    enrollmentId:randomUUID(),entitlementId:randomUUID(),progressId:randomUUID(),progressOperationId:randomUUID(),revisionId:randomUUID(),
    scenario:"start-module2",email:`m3-${batch}-${letter}@oak.test`,displayName:`DEMO Module 3 Ready ${batch} ${letter.toUpperCase()}`,passwordHash:await hashPassword(password)})));
  let sql=readFileSync(new URL("sql/renewal-fixtures.seed.sql",import.meta.url),"utf8");
  const credentialGuard="r.email<>'renewal.'||r.scenario||'@example.test'";
  if(!sql.includes(credentialGuard))throw new Error();
  sql=sql.replace(credentialGuard,()=>"r.email!~'^m3-[0-9a-f]{8}-[abc]@oak[.]test$'")
    .replaceAll("oak_renewal_fixtures","oak_module3_eval_fixtures").replaceAll("renewal-demo-v1","module3-eval-v1")
    .replaceAll("DEMO Renewal","DEMO Module 3")
    .replace("\'DEMO Module 3\',r.scenario", "\'DEMO Module 3\',split_part(r.email,\'@\',1)")
    .replace("SELECT pg_advisory_xact_lock(00720261115::bigint);","SELECT pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));")
    .replace(" INSERT INTO oak_module3_eval_fixtures.batches(name,definition)",`${readFileSync(new URL("sql/module3-evaluation-source.sql",import.meta.url),"utf8")}\n INSERT INTO oak_module3_eval_fixtures.batches(name,definition)`)
    .replaceAll("Expired first package; ready to test renewal","Module 3 appointment elapsed; ready for evaluation and explicit belt promotion")
    .replace("Created three renewal demos: expired first packages, no attendance deductions, no OTP/Storage/outcomes/renewal claims","Created three synthetic evaluation-ready Module 3 Students; no result or Yellow Belt promotion recorded");
  sql=sql.replace("__PRIVATE_RENEWAL_FIXTURE_JSON__",()=>JSON.stringify({format:1,adminId,students}).replaceAll("'","''"));
  mkdirSync(folder,{recursive:true});writeFileSync(target,sql,{flag:"wx",mode:0o600});
  writeFileSync(new URL("module3-evaluation-login.txt",folder),`Password: ${password}\n${students.map(student=>`${student.displayName}: ${student.email}`).join("\n")}\nPrimary account: ${students[0]!.email}\nReady only after SQL commits. No actual receipt/ID files are uploaded.\n`,{flag:"wx",mode:0o600});
  console.table(students.map(({displayName,email})=>({displayName,email})));
  console.log("Private seed SQL: output/private-walkthrough-fixtures/seed-module3-evaluation.sql");
  console.log("Private login: output/private-walkthrough-fixtures/module3-evaluation-login.txt. Database unchanged; run SQL only in confirmed shared development project.");
} catch {
  console.error("Module 3 seed generation refused. Check development/Admin settings or existing output. Do not overwrite prior fixture files.");process.exitCode=1;
}
