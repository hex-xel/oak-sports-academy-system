import {randomUUID,randomBytes} from "node:crypto";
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
  const target=new URL("seed-module1-evaluation.sql",folder);
  if(existsSync(target))throw new Error();
  const batch=randomUUID().slice(0,8),password=randomBytes(12).toString("hex")+"Aa1!";
  const student={id:randomUUID(),applicationId:randomUUID(),profileId:randomUUID(),checkoutId:randomUUID(),paymentId:randomUUID(),
    enrollmentId:randomUUID(),entitlementId:randomUUID(),progressId:randomUUID(),progressOperationId:randomUUID(),revisionId:randomUUID(),
    scenario:"repeat-module1",email:`evaluation.module1-${batch}@example.test`,displayName:`DEMO Module 1 Evaluation ${batch}`,passwordHash:await hashPassword(password)};
  let sql=readFileSync(new URL("sql/renewal-fixtures.seed.sql",import.meta.url),"utf8");
  sql=sql.replace("jsonb_array_length(data->'students')<>3","jsonb_array_length(data->'students')<>1")
    .replace("r.email<>'renewal.'||r.scenario||'@example.test'",()=>"r.email!~'^evaluation[.]module1-[0-9a-f]{8}@example[.]test$'")
    .replace("INTERVAL '60 days'","INTERVAL '25 days'")
    .replaceAll("oak_renewal_fixtures","oak_module1_eval_fixtures").replaceAll("renewal-demo-v1","module1-eval-v1")
    .replace("SELECT pg_advisory_xact_lock(00720261115::bigint);","SELECT pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));")
    .replace(" INSERT INTO oak_module1_eval_fixtures.batches(name,definition)",`${readFileSync(new URL("sql/module1-evaluation-source.sql",import.meta.url),"utf8")}\n INSERT INTO oak_module1_eval_fixtures.batches(name,definition)`)
    .replaceAll("Expired first package; ready to test renewal","Module 1: ten Present sessions; ready for checklist evaluation")
    .replace("Created three renewal demos: expired first packages, no attendance deductions, no OTP/Storage/outcomes/renewal claims","Created synthetic Module 1 evaluation Student with ten accounted Present sessions; no checklist result recorded");
  sql=sql.replace("__PRIVATE_RENEWAL_FIXTURE_JSON__",()=>JSON.stringify({format:1,adminId,students:[student]}).replaceAll("'","''"));
  mkdirSync(folder,{recursive:true});writeFileSync(target,sql,{flag:"wx",mode:0o600});
  writeFileSync(new URL("module1-evaluation-login.txt",folder),`Student: ${student.displayName}\nEmail: ${student.email}\nPassword: ${password}\nModule 1: ready for evaluation after SQL commits.\n`,{flag:"wx",mode:0o600});
  console.log(`Student: ${student.displayName}\nEmail: ${student.email}`);
  console.log("Private seed SQL: output/private-walkthrough-fixtures/seed-module1-evaluation.sql");
  console.log("Private login: output/private-walkthrough-fixtures/module1-evaluation-login.txt. Database unchanged; run SQL only in confirmed shared development project.");
} catch {
  console.error("Module 1 seed generation refused. Check development/Admin settings or existing output. Do not overwrite prior fixture files.");process.exitCode=1;
}
