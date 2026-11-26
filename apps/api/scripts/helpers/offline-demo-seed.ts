import {randomUUID,createHash,randomBytes} from "node:crypto";
import {mkdirSync,writeFileSync} from "node:fs";
import type {Prisma,PrismaClient} from "@prisma/client";
import sharp from "sharp";
import {hashPassword} from "../../src/modules/auth/password.service.js";
import {createLocalRegistrationStorage} from "../../src/modules/documents/local-storage.js";
import {validateRegistrationImage} from "../../src/modules/documents/image-validation.js";
import {readPaymentDestination} from "../../src/modules/enrollment/enrollment.destinations.js";
import {initializeSchedulingBands} from "../../src/modules/scheduling/scheduling.service.js";
import {markAttendance} from "../../src/modules/attendance/attendance.service.js";
import {getRenewalEligibility,createRenewalCheckout,submitRenewalPayment,decideRenewalPayment} from "../../src/modules/enrollment/renewal.service.js";
import {readAdminModuleChecklists,readAdminModule3Checklist} from "../../src/modules/enrollment/module-checklist.service.js";

type Tx=Prisma.TransactionClient;
type Account={alias:string;email:string;id:string;applicationId:string;checkoutId:string;paymentId:string;enrollmentId:string;grantId:string;scenario:string};
const definitions=[
 ["Module 1 evaluation","m1@oak.test","m1"],["Module 1 companion B","m1b@oak.test","m1"],["Module 1 companion C","m1c@oak.test","m1"],
 ["Module 3 evaluation","m3@oak.test","m3"],["Module 3 companion B","m3b@oak.test","m3"],["Module 3 companion C","m3c@oak.test","m3"],
 ["Pending payment","pay@oak.test","pending"],["Regular training","regular@oak.test","regular"],
 ["Regular companion B","regularb@oak.test","regular"],["Regular companion C","regularc@oak.test","regular"],
 ["Elite one-on-one","elite@oak.test","elite"]] as const;
const password="12345aA_";
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");

/** Seed only the marked loopback defense DB. One owned batch, synthetic identities/files and no destructive reset; reruns retain actual tested states. */
export async function seedOfflineDemo(client:PrismaClient):Promise<void>{
 const url=new URL(process.env.DIRECT_URL??"");
 if(process.env.OAK_OFFLINE!=="1"||process.env.NODE_ENV!=="development"||url.hostname!=="127.0.0.1"||url.port!=="55433"||url.pathname!=="/oak_defense")throw new Error("Offline seed target refused.");
 const [marker]=await client.$queryRaw<Array<{name:string}>>`SELECT name FROM oak_defense_control.marker`;
 if(marker?.name!=="oak_defense_v1")throw new Error("Offline marker missing.");
 let stage="private local storage";
 const storage=createLocalRegistrationStorage();
 const destination=readPaymentDestination();if(destination.mode!=="synthetic")throw new Error("Offline seeds require synthetic payment destinations.");
 const noise=randomBytes(600*600*3);
 const encoded=await sharp(noise,{raw:{width:600,height:600,channels:3}}).composite([{input:Buffer.from('<svg width="600" height="600"><rect x="20" y="210" width="560" height="180" fill="white"/><text x="40" y="275" font-size="40">SYNTHETIC DEMO</text><text x="40" y="340" font-size="32">NOT A REAL DOCUMENT</text></svg>')}]).png().toBuffer();
 const image=await validateRegistrationImage({bytes:encoded,fileName:"demo.png",mimeType:"image/png"});
 const hashes=await Promise.all(definitions.map(()=>hashPassword(password)));
 const contextHashes:string[]=[];
 async function context(tx:Tx,id:string){const digest=hash(randomUUID());await tx.$queryRaw`SELECT * FROM public.oak_create_session(${id}::uuid,${digest},NULL,NULL)`;
  await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${digest})`;contextHashes.push(digest);}
 async function file(userId:string){const id=randomUUID(),key=`${userId}/${id}.png`;await storage.upload(key,image);return {id,key};}
 async function receipt(tx:Tx,account:Account,checkoutId=account.checkoutId){
  const checkout=await tx.enrollmentCheckout.findUniqueOrThrow({where:{id:checkoutId}}),asset=await file(account.id);
  const readyAt=new Date();
  await tx.paymentReceipt.create({data:{id:asset.id,operationId:randomUUID(),userId:account.id,checkoutId,amountDueCentavos:checkout.amountDueCentavos,
   objectKey:asset.key,mimeType:image.mimeType,byteSize:image.byteSize,checksum:image.checksum,width:image.width,height:image.height,state:"READY",createdAt:readyAt,readyAt}});
  return asset.id;
 }
 async function complete(tx:Tx,account:Account,module:1|2,paymentId:string,actor:string){
  const saved=new Date(),operation=randomUUID(),revision=randomUUID();
  let progress=await tx.moduleProgress.findFirst({where:{enrollmentId:account.enrollmentId,module}});
  if(!progress)progress=await tx.moduleProgress.create({data:{enrollmentId:account.enrollmentId,userId:account.id,module}});
  if(progress.state!=="IN_PROGRESS"||progress.version!==1)throw new Error("Unexpected new synthetic module source.");
  await tx.moduleProgressOperation.create({data:{operationId:operation,actorId:actor,enrollmentId:account.enrollmentId,userId:account.id,module,action:"COMPLETE",expectedVersion:1,
   requestHash:hash(operation),receipt:{syntheticFixture:true},createdAt:saved}});
  await tx.moduleProgress.update({where:{id:progress.id},data:{state:"COMPLETED",version:2,completedAt:saved,latestRevisionId:revision,updatedAt:saved}});
  await tx.moduleProgressRevision.create({data:{id:revision,progressId:progress.id,enrollmentId:account.enrollmentId,userId:account.id,module,version:2,
   oldState:"IN_PROGRESS",newState:"COMPLETED",sourcePaymentId:paymentId,actorId:actor,operationId:operation,action:"COMPLETE",expectedVersion:1,
   note:"Synthetic offline prerequisite assessment; not a real academy result.",dependencySnapshot:{syntheticFixture:true},createdAt:saved}});
 }
 let accounts:Account[]=[];
 try{
 accounts=await client.$transaction(async tx=>{
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0))::text`;
  await tx.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS oak_defense_control.demo_seed (name text PRIMARY KEY, accounts jsonb NOT NULL)');
  await tx.$executeRawUnsafe('REVOKE ALL ON oak_defense_control.demo_seed FROM PUBLIC,oak_runtime');
  stage="owned seed manifest";
  const existing=await tx.$queryRaw<Array<{accounts:Account[]}>>`SELECT accounts FROM oak_defense_control.demo_seed WHERE name='defense-students-v1' FOR UPDATE`;
  if(existing[0]){
   const rows=existing[0].accounts;
   if(rows.length!==definitions.length)throw new Error("Seed manifest changed; existing accounts retained.");
   for(const account of rows){const owner=await tx.user.findUnique({where:{id:account.id}});if(owner?.email!==account.email)throw new Error("Existing seed identity mismatch; no reset performed.");}
   return rows;
  }
  const collisions=await tx.user.count({where:{email:{in:definitions.map(row=>row[1])}}});if(collisions)throw new Error("Reserved demo email already exists without this manifest. Existing accounts were not adopted or reset.");
  stage="Admin, coach, area and offer prerequisites";
  const admin=await tx.user.findUniqueOrThrow({where:{email:"admin@example.test"}});if(admin.role!=="ADMIN"||admin.status!=="ACTIVE")throw new Error("Active offline Admin required.");
  await context(tx,admin.id);await initializeSchedulingBands(tx,randomUUID());await tx.$queryRaw`SELECT count(*) FROM public.oak_training_offers()`;
  const coaches=await tx.schedulingCoach.findMany({where:{active:true}});if(coaches.length!==1)throw new Error("Exactly one active offline coach required.");const coach=coaches[0]!;
  let area=await tx.trainingArea.findFirst({where:{active:true}});if(!area)area=await tx.trainingArea.create({data:{displayName:"Defense Demo Area",createdById:admin.id}});
  const band=await tx.schedulingAgeBand.findFirstOrThrow({where:{code:"AGE_16_PLUS"}});
  const display={coachName:coach.displayName,areaName:area.displayName};
  const now=new Date();const output:Account[]=[];
  for(const [index,definition] of definitions.entries()){
   const [alias,email,scenario]=definition;stage=`creating ${alias}`;
   const account:Account={alias,email,scenario,id:randomUUID(),applicationId:randomUUID(),checkoutId:randomUUID(),paymentId:randomUUID(),enrollmentId:randomUUID(),grantId:randomUUID()};
   const experienced=scenario==="regular"||scenario==="elite";
   const saved=new Date(now.getTime()-(scenario==="m1"?25:scenario==="m3"?70:0)*86_400_000);
   const code=scenario==="elite"?"EXPERIENCED_ELITE_NO_UNIFORM":experienced?"EXPERIENCED_GROUP_NO_UNIFORM":"MODULE_1_GROUP";
   const offer=await tx.trainingOffer.findUniqueOrThrow({where:{code}});if(!offer.enabled)throw new Error(`Enable demo offer ${code} before seeding.`);
   await tx.user.create({data:{id:account.id,email,passwordHash:hashes[index]!,displayName:`DEMO ${alias}`,role:"STUDENT",status:"ACTIVE",emailVerifiedAt:saved}});
   await tx.registrationApplication.create({data:{id:account.applicationId,userId:account.id,studentType:experienced?"EXPERIENCED":"NEW_WHITE_BELT",stage:"SUBMITTED",status:"APPROVED",
    startOperationId:randomUUID(),submitOperationId:randomUUID(),submissionHash:hash(account.id),submittedAt:saved,approvedAt:saved}});
   const birth=new Date(now);birth.setUTCFullYear(birth.getUTCFullYear()-21);birth.setUTCMonth(birth.getUTCMonth()-6);
   await tx.studentProfile.create({data:{applicationId:account.applicationId,firstName:"DEMO",surname:alias,gender:"female",dateOfBirth:birth,ageAtSubmission:21,mobile:"9171234567",
    houseAndLot:"Synthetic only",barangay:"Synthetic only",municipality:"Taguig",province:"Metro Manila",validIdType:"school-id"}});
   const consent=await tx.consentEvidence.create({data:{applicationId:account.applicationId,operationId:randomUUID(),policyVersion:"registration-2026-11-06",waiver:true,fitness:true,terms:true}});
   for(const slot of ["PHOTO_2X2","VALID_ID","VALID_ID_BACK"] as const){const asset=await file(account.applicationId);
    await tx.registrationDocument.create({data:{id:asset.id,applicationId:account.applicationId,consentId:consent.id,operationId:randomUUID(),slot,state:"ATTACHED",objectKey:asset.key,
     mimeType:image.mimeType,byteSize:image.byteSize,checksum:image.checksum,width:image.width,height:image.height}});}
   await tx.enrollmentCheckout.create({data:{id:account.checkoutId,userId:account.id,applicationId:account.applicationId,offerId:offer.id,offerVersion:offer.version,offerCode:offer.code,
    studentType:offer.studentType,amountDueCentavos:offer.amountDueCentavos,includesUniform:offer.includesUniform,paidSessions:8,bonusSessions:2,classMinutes:offer.classMinutes,
    frequency:3,availability:"weekday",program:experienced?"mixed":null,destinationSnapshot:destination,operationId:randomUUID(),payloadHash:hash(account.checkoutId),createdAt:saved}});
   await tx.enrollmentPayment.create({data:{id:account.paymentId,userId:account.id,checkoutId:account.checkoutId,amountSentCentavos:offer.amountDueCentavos,method:"QR_PH",
    reference:`OFFLINE-${account.paymentId}`,canonicalReference:`OFFLINE-${account.paymentId.toUpperCase()}`,operationId:randomUUID(),payloadHash:hash(account.paymentId),createdAt:saved}});
   const receiptId=await receipt(tx,account);await tx.paymentReceipt.update({where:{id:receiptId},data:{paymentId:account.paymentId}});
   if(scenario!=="pending"){
    await tx.enrollmentPayment.update({where:{id:account.paymentId},data:{status:"CONFIRMED",version:2,decisionOperationId:randomUUID(),decisionHash:hash(randomUUID()),decidedBy:admin.id,decidedAt:saved}});
    await tx.studentEnrollment.create({data:{id:account.enrollmentId,userId:account.id,applicationId:account.applicationId,paymentId:account.paymentId}});
    const [end]=await tx.$queryRaw<Array<{value:Date}>>`SELECT public.oak_package_month_end(${saved}::timestamptz) AS value`;
    await tx.packageEntitlement.create({data:{id:account.grantId,enrollmentId:account.enrollmentId,userId:account.id,startsAt:saved,endsAt:end!.value}});
    await tx.registrationApplication.update({where:{id:account.applicationId},data:{status:"ENROLLED",version:2}});
    if(!experienced)await tx.$executeRaw`INSERT INTO public.initial_white_belt_awards("userId","enrollmentId","paymentId","actorId","awardedAt") VALUES(${account.id}::uuid,${account.enrollmentId}::uuid,${account.paymentId}::uuid,${admin.id}::uuid,${saved})`;
   }
   output.push(account);
  }
  async function available(start:Date,end:Date){const [result]=await tx.$queryRaw<Array<{safe:boolean}>>`SELECT
   NOT EXISTS(SELECT 1 FROM public.group_training_sessions WHERE state<>'CANCELLED' AND "startsAt"<${end} AND ${start}<"endsAt")
   AND NOT EXISTS(SELECT 1 FROM public.trial_slots WHERE active AND starts_at<${end} AND ${start}<ends_at)
   AND NOT EXISTS(SELECT 1 FROM public.trial_assessments WHERE "startsAt"<${end} AND ${start}<"endsAt")
   AND NOT EXISTS(SELECT 1 FROM public.module_3_sessions WHERE state<>'CANCELLED' AND starts_at<${end} AND ${start}<ends_at) AS safe`;return result?.safe===true;}
  stage="Module 1 historical attendance";
  const m1=output.filter(row=>row.scenario==="m1");let count=0;
  await context(tx,admin.id);
  for(let day=24;day>=2&&count<10;day--){const date=new Date(now.getTime()-day*86_400_000);date.setUTCHours(1,0,0,0);if([0,6].includes(date.getUTCDay()))continue;
   const end=new Date(date.getTime()+90*60_000);if(!await available(date,end))continue;
   const session=await tx.groupTrainingSession.create({data:{ageBandId:band.id,ageBandVersion:band.policyVersion,coachId:coach.id,areaId:area.id,studentType:"NEW_WHITE_BELT",module:1,
    startsAt:date,endsAt:end,state:"PUBLISHED",publishedAt:date,displaySnapshot:display,createdById:admin.id,updatedById:admin.id}});
   const changes=[];for(const account of m1){const assignment=await tx.sessionAssignment.create({data:{sessionId:session.id,studentId:account.id,entitlementId:account.grantId,eligibilitySnapshot:{syntheticFixture:true},publishedAt:date,createdById:admin.id}});
    changes.push({assignmentId:assignment.id,expectedAttendanceVersion:0,mark:"Present" as const});}
   await markAttendance(tx,session.id,{operationId:randomUUID(),expectedSessionVersion:1,confirmed:true,changes});count++;
  }
  if(count!==10)throw new Error("Ten historical Module 1 intervals unavailable; seed rolled back.");
  for(const account of m1){const ready=await readAdminModuleChecklists(tx,account.id,{});if(!ready.modules.find(row=>row.module===1)?.canRecord)throw new Error("Module 1 readiness check failed.");}
  const m3=output.filter(row=>row.scenario==="m3");const applications:Array<{id:string;studentId:string;enrollmentId:string}>=[];
  for(const account of m3){stage=`Module 3 prerequisites for ${account.email}`;
   await complete(tx,account,1,account.paymentId,admin.id);await context(tx,account.id);
   const state=await getRenewalEligibility(tx),offer=state.offers.find(row=>row.code==="MODULE_2_GROUP_RENEWAL");if(!offer||!state.currentPackageVersion)throw new Error("Module 2 source offer unavailable.");
   const quote=await createRenewalCheckout(tx,{operationId:randomUUID(),offerId:offer.id,offerVersion:offer.version,expectedCurrentPackageVersion:state.currentPackageVersion,
    expectedProgressVersion:state.progressVersion,frequency:3,availability:"weekday"},destination);
   const receiptId=await receipt(tx,account,quote.id);
   const payment=await submitRenewalPayment(tx,{operationId:randomUUID(),checkoutId:quote.id,receiptId,method:"qr_ph",amountSentCentavos:quote.offer.amountDueCentavos,reference:`OFFLINE-M2-${randomUUID()}`},destination);
   await context(tx,admin.id);await decideRenewalPayment(tx,payment.id,{operationId:randomUUID(),expectedVersion:payment.version,decision:"CONFIRM",confirmed:true});
   await complete(tx,account,2,payment.id,admin.id);
   const id=randomUUID();await tx.$executeRaw`INSERT INTO public.belt_evaluation_applications(id,enrollment_id,student_id,submitted_at,reviewed_at,reviewed_by)
    VALUES(${id}::uuid,${account.enrollmentId}::uuid,${account.id}::uuid,${new Date(now.getTime()-86_400_000)},${new Date(now.getTime()-86_400_000+60_000)},${admin.id}::uuid)`;
   applications.push({id,studentId:account.id,enrollmentId:account.enrollmentId});
  }
  stage="elapsed Module 3 appointment";
  let booked=false;
  for(let hour=4;hour<=24&&!booked;hour+=2){const start=new Date(now.getTime()-hour*3600_000),end=new Date(start.getTime()+60*60_000);start.setUTCSeconds(0,0);end.setUTCSeconds(0,0);
   if(!await available(start,end))continue;const id=randomUUID();
   await tx.$executeRaw`INSERT INTO public.module_3_sessions(id,age_band_id,age_band_version,coach_id,area_id,starts_at,ends_at,capacity,state,display_snapshot,published_at,created_by,updated_by)
    VALUES(${id}::uuid,${band.id}::uuid,${band.policyVersion},${coach.id}::uuid,${area.id}::uuid,${start},${end},10,'PUBLISHED',${JSON.stringify(display)}::jsonb,${start},${admin.id}::uuid,${admin.id}::uuid)`;
   for(const member of applications)await tx.$executeRaw`INSERT INTO public.module_3_session_members(session_id,application_id,student_id,enrollment_id)
    VALUES(${id}::uuid,${member.id}::uuid,${member.studentId}::uuid,${member.enrollmentId}::uuid)`;
   booked=true;
  }
  if(!booked)throw new Error("Elapsed Module 3 booking interval unavailable.");
  for(const account of m3){const ready=await readAdminModule3Checklist(tx,account.id);if(!ready.canRecord)throw new Error("Module 3 readiness check failed.");}
  // Upcoming real assignments give Regular/Elite accounts visible Schedule and Home states.
  for(const kind of ["regular","elite"]){stage=`upcoming ${kind} assignment`;let scheduled=false;
   for(let day=1;day<=10&&!scheduled;day++){const start=new Date(now.getTime()+day*86_400_000);start.setUTCHours(kind==="regular"?1:4,0,0,0);if([0,6].includes(start.getUTCDay()))continue;
    const end=new Date(start.getTime()+(kind==="elite"?60:90)*60_000);if(!await available(start,end))continue;
    for(const resource of [{coachId:coach.id},{areaId:area.id}])await tx.schedulingAvailability.create({data:{...resource,startsAt:start,endsAt:end,createdById:admin.id}});
    const session=await tx.groupTrainingSession.create({data:{classType:kind==="elite"?"ELITE":"GROUP",ageBandId:band.id,ageBandVersion:band.policyVersion,coachId:coach.id,areaId:area.id,
     studentType:"EXPERIENCED",program:"mixed",capacity:kind==="elite"?1:10,startsAt:start,endsAt:end,state:"PUBLISHED",publishedAt:now,displaySnapshot:display,createdById:admin.id,updatedById:admin.id}});
    for(const account of output.filter(row=>row.scenario===kind))await tx.sessionAssignment.create({data:{sessionId:session.id,studentId:account.id,entitlementId:account.grantId,
     eligibilitySnapshot:{syntheticFixture:true},publishedAt:now,createdById:admin.id}});scheduled=true;
   }if(!scheduled)throw new Error("Upcoming demo scheduling interval unavailable.");
  }
  for(const digest of contextHashes)await tx.$executeRaw`UPDATE public.sessions SET "revokedAt"=clock_timestamp() WHERE "tokenHash"=${digest}`;
  await tx.$executeRaw`INSERT INTO oak_defense_control.demo_seed(name,accounts) VALUES('defense-students-v1',${JSON.stringify(output)}::jsonb)`;
  stage="deferred data consistency";
  await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE');
  return output;
 },{timeout:120_000,maxWait:10_000});
 }catch(error){
  const failure=error as {code?:unknown;meta?:{code?:unknown}};
  const codes=[failure?.code,failure?.meta?.code].filter(value=>typeof value==="string"&&/^[A-Z0-9_]{3,40}$/.test(value));
  console.error(`Offline demo seed failed at ${stage}${codes.length?` (${codes.join(", ")})`:""}. Keep files and history intact; no reset.`);throw new Error("Offline demo seed failed; review the safe stage above.");
 }
 const folder=new URL("../../../../output/offline-defense/",import.meta.url);mkdirSync(folder,{recursive:true});
 const lines=["# Private offline demonstration accounts","",`Student password: ${password}`,"","| Scenario | Email |","|---|---|",...accounts.map(row=>`| ${row.alias} | ${row.email} |`),"","Reruns preserve current records, passwords and evaluation outcomes; they do not reset consumed scenarios."];
 writeFileSync(new URL("accounts.md",folder),lines.join("\n"));
 console.table(accounts.map(({alias,email})=>({alias,email})));
 console.log("Offline demo batch retained/created. Private login list: output/offline-defense/accounts.md. No shared database changed.");
}
