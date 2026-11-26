import {checkRenewalFoundationSecurity} from "./helpers/renewal-security.js";
import {checkSchedulingFoundationSecurity} from "./helpers/scheduling-security.js";
import {checkPaymentReceiptSecurity} from "./helpers/payment-receipt-security.js";
import {checkAttendanceFoundationSecurity} from "./helpers/attendance-security.js";
import {checkModule3SchedulingSecurity} from "./helpers/module-3-scheduling-security.js";
import {checkEliteFoundationSecurity} from "./helpers/elite-security.js";
import {checkProfilePhotoReplacementSecurity} from "./helpers/profile-photo-security.js";
import {checkInitialBeltSecurity} from "./helpers/initial-belt-security.js";
import {existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync} from "node:fs";
import {randomBytes, randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";
import {createRequire} from "node:module";
import {PrismaClient} from "@prisma/client";
import {REVIEWED_MIGRATIONS} from "./helpers/migration-manifest.js";

const root=fileURLToPath(new URL("../../../",import.meta.url));
const folder=fileURLToPath(new URL("../../../output/offline-defense/",import.meta.url));
const config=folder+"api.env";
const require=createRequire(import.meta.url);
const mode=process.argv[2];
let client:PrismaClient|undefined;
try {
  if(mode==="prepare") {
    if(existsSync(config))throw new Error("Offline configuration already exists; keep it to retain access to existing local data.");
    mkdirSync(folder,{recursive:true});
    const password=randomBytes(24).toString("hex");
    const runtime=randomBytes(24).toString("hex");
    const demo=randomBytes(12).toString("hex")+"Aa1!";
    const url=(user:string,pw:string)=>`postgresql://${user}:${pw}@127.0.0.1:55433/oak_defense`;
    writeFileSync(config,`OAK_OFFLINE=1\nNODE_ENV=development\nPORT=4000\nDATABASE_URL=${url("oak_api",runtime)}\nDIRECT_URL=${url("postgres",password)}\nREGISTRATION_EMAIL_TRANSPORT=mailpit\nREGISTRATION_OTP_HMAC_KEY=${randomBytes(32).toString("hex")}\nOFFLINE_STORAGE_KEY=${randomBytes(32).toString("hex")}\nOFFLINE_DEMO_PASSWORD=${demo}\n`,{flag:"wx",mode:0o600});
    writeFileSync(folder+"services.env",`OFFLINE_DB_PASSWORD=${password}\n`,{flag:"wx",mode:0o600});
    console.log("Offline configuration prepared under ignored output/offline-defense. Keep files private. Next start Docker services.");
  } else {
    if(!["migrate","api","credentials","seed"].includes(mode??"")||!existsSync(config))throw new Error("Run prepare first; choose migrate, api, credentials or seed.");
    // Explicitly replace inherited cloud settings; never load the development .env.
    const values=readFileSync(config,"utf8");
    for(const line of values.trim().split(/\r?\n/)){const split=line.indexOf("=");if(split>0)process.env[line.slice(0,split)]=line.slice(split+1);}
    for(const key of ["DATABASE_URL","DIRECT_URL"]){const url=new URL(process.env[key]!);if(url.hostname!=="127.0.0.1"||url.port!=="55433"||url.pathname!=="/oak_defense")throw new Error("Offline target refused.");}
    if(mode==="api") {
      const {startServer}=await import("../src/server.js");
      await startServer();
      console.log("OFFLINE DEFENSE: local database, local private files, Mailpit. No cloud fallback.");
    } else if(mode==="credentials") {
      console.log("Local synthetic Admin: admin@example.test");
      console.log(`Private local demo password: ${process.env.OFFLINE_DEMO_PASSWORD}`);
    } else {
      client=new PrismaClient({datasources:{db:{url:process.env.DIRECT_URL!}},log:[],errorFormat:"minimal"});
      const marker=await client.$queryRaw<Array<{name:string}>>`SELECT name FROM oak_defense_control.marker`;
      if(marker.length!==1||marker[0]?.name!=="oak_defense_v1")throw new Error("Defense database marker missing.");
      if(mode==="seed") {
        const {seedOfflineDemo}=await import("./helpers/offline-demo-seed.js");
        await seedOfflineDemo(client);
      } else {
      const dirs=readdirSync(root+"apps/api/prisma/migrations",{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>x.name).sort();
      if(JSON.stringify(dirs)!==JSON.stringify(REVIEWED_MIGRATIONS))throw new Error("Unreviewed migration directory.");
      const result=spawnSync(process.execPath,[require.resolve("prisma/build/index.js"),"migrate","deploy","--schema",root+"apps/api/prisma/schema.prisma"],{stdio:"inherit",env:{...process.env,DATABASE_URL:process.env.DIRECT_URL!}});
      if(result.status!==0||result.error)throw new Error("Offline migration failed. Stop; do not reset or resolve history blindly.");
      const runtimePassword=new URL(process.env.DATABASE_URL!).password;
      if(!/^[a-f0-9]{48}$/.test(runtimePassword))throw new Error("Invalid local runtime credential.");
      await client.$executeRawUnsafe(`DO $role$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_api') THEN CREATE ROLE oak_api LOGIN NOINHERIT; END IF; END $role$`);
      await client.$executeRawUnsafe(`ALTER ROLE oak_api WITH LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${runtimePassword}'`);
      await client.$executeRawUnsafe("GRANT oak_runtime TO oak_api");
      await checkPaymentReceiptSecurity(client,"oak_api");
      await checkAttendanceFoundationSecurity(client,"oak_api");
      await checkSchedulingFoundationSecurity(client,"oak_api");
      await checkModule3SchedulingSecurity(client,"oak_api");
      await checkEliteFoundationSecurity(client);
      await checkProfilePhotoReplacementSecurity(client);
      await checkInitialBeltSecurity(client);
      await checkRenewalFoundationSecurity(client,"oak_api",detail=>console.error(detail));
      const {hashPassword}=await import("../src/modules/auth/password.service.js");
      const passwordHash=await hashPassword(process.env.OFFLINE_DEMO_PASSWORD!);
      await client.user.upsert({where:{email:"admin@example.test"},update:{},create:{id:randomUUID(),email:"admin@example.test",passwordHash,displayName:"Defense Administrator",role:"ADMIN",status:"ACTIVE",emailVerifiedAt:new Date()}});
      const coachResult=await client.$transaction(async tx=>{
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0))::text`;
        const coaches=await tx.schedulingCoach.findMany({select:{id:true,displayName:true,active:true}});
        if(coaches.length===0){
          const admin=await tx.user.findUniqueOrThrow({where:{email:"admin@example.test"},select:{id:true,role:true,status:true}});
          if(admin.role!=="ADMIN"||admin.status!=="ACTIVE")throw new Error("Offline fixture Admin must be active.");
          await tx.schedulingCoach.create({data:{displayName:"Coach John",active:true,createdById:admin.id}});
          return "Coach John created for offline scheduling.";
        }
        const active=coaches.filter(coach=>coach.active);
        if(active.length!==1)throw new Error("Existing offline coach records retained. Exactly one active coach must be reviewed; no coaches were overwritten.");
        return active[0]!.displayName==="Coach John" ? "Coach John already active; existing record retained."
          : "Existing active offline coach retained; no replacement created.";
      });
      console.log(coachResult);
      const runtime=new PrismaClient({datasources:{db:{url:process.env.DATABASE_URL!}},log:[],errorFormat:"minimal"});
      try {
        const [role]=await runtime.$queryRaw<Array<{name:string;unsafe:boolean}>>`SELECT current_user AS name,rolsuper OR rolbypassrls AS unsafe FROM pg_roles WHERE rolname=current_user`;
        if(role?.name!=="oak_api"||role.unsafe)throw new Error("Restricted runtime failed.");
      } finally {await runtime.$disconnect();}
      console.log("Offline migrations and restricted runtime ready. Synthetic Admin created if absent. Use credentials command privately.");
      }
    }
  }
} catch(error) {
  const code=error && typeof error==="object" && "code" in error ? error.code : undefined;
  if(code==="EADDRINUSE")console.error("Offline API could not start: port4000 is already in use. Stop the existing API process, then retry. No database reset is needed.");
  else if(code==="EACCES"||code==="EPERM")console.error("Offline startup was denied by the operating system. Check file locks and port permissions; no database reset is needed.");
  else if(typeof code==="string" && /^[A-Z0-9_]{3,40}$/.test(code))console.error(`Offline setup failed (${code}). Keep database history intact; share this safe code only.`);
  else console.error(error instanceof Error && !("code" in error)?error.message:"Offline setup failed. Keep database history intact; share only safe terminal output.");
  process.exitCode=1;
} finally {await client?.$disconnect();}
