import { randomUUID } from "node:crypto";
import { existsSync,mkdirSync,readFileSync,writeFileSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { hashPassword } from "../src/modules/auth/password.service.js";
import { registrationDevelopmentUrl } from "./helpers/registration-development-target.js";

// Offline authoring only. Reuse private seed credentials; never connect to DB or send mail.
try{
 if(process.env.NODE_ENV==="production")throw new Error();
 for(const name of [".env",".env.seed"]){const path=fileURLToPath(new URL(`../${name}`,import.meta.url));if(existsSync(path))loadEnvFile(path);}
 if(process.env.NODE_ENV!=="development"||process.env.SEED_CONFIRM!=="DEVELOPMENT_FIXTURES_ONLY")throw new Error();
 registrationDevelopmentUrl(process.env.DIRECT_URL,"postgres");
 const password=process.env.SEED_PASSWORD,adminId=process.env.TRAINING_FIXTURE_ADMIN_ID;
 if(!password||password.length<12||password.length>128||!adminId||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(adminId))throw new Error();
 const directory=new URL("../../../output/private-training-fixtures/",import.meta.url),target=new URL("seed-renewal-fixtures.sql",directory);
 if(existsSync(target))throw new Error();mkdirSync(directory,{recursive:true});
 const students=[];
 for(const scenario of ["repeat-module1","start-module2","experienced"]){students.push({id:randomUUID(),applicationId:randomUUID(),profileId:randomUUID(),checkoutId:randomUUID(),paymentId:randomUUID(),enrollmentId:randomUUID(),entitlementId:randomUUID(),progressId:randomUUID(),progressOperationId:randomUUID(),revisionId:randomUUID(),scenario,email:`renewal.${scenario}@example.test`,displayName:`DEMO Renewal ${scenario}`,passwordHash:await hashPassword(password)});}
 const payload=JSON.stringify({format:1,adminId,students}),template=readFileSync(new URL("sql/renewal-fixtures.seed.sql",import.meta.url),"utf8");
 writeFileSync(target,template.replace("__PRIVATE_RENEWAL_FIXTURE_JSON__",()=>payload.replaceAll("'","''")),{flag:"wx"});
 console.log("Offline renewal SQL prepared: output/private-training-fixtures/seed-renewal-fixtures.sql (3 expired demo accounts). Database unchanged. Keep private; follow docs/development-renewal-fixtures.md.");
}catch{console.error("Renewal fixture generation refused. Check private development seed settings/Admin UUID or existing output. No DB connection opened; do not share credentials/hashes.");process.exitCode=1;}
