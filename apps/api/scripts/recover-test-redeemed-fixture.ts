import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Prisma, PrismaClient } from "@prisma/client";
import { verifyPassword } from "../src/modules/auth/password.service.js";
import { REVIEWED_MIGRATIONS } from "./helpers/migration-manifest.js";
import { matchesMigrationLineEndings } from "./helpers/migration-checksum.js";

// One interrupted T019 Present-correction case only. Never loads .env or accepts a target override.
const client = new PrismaClient({ datasources: { db: {
  url: "postgresql://postgres:oak_test_only_admin@127.0.0.1:55432/oak_auth_test?connection_limit=1",
} }, log: [], errorFormat: "minimal" });
type Row = Record<string, unknown>;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
// Child-first, exact expected counts from the reported interrupted case. Any extra table/data refuses recovery.
const inventory = [
  ["medical_credit_redemptions",1], ["renewal_activations",1], ["renewal_checkout_context",1],
  ["medical_credit_revisions",2], ["medical_carry_credits",1], ["absence_decisions",1],
  ["absence_requests",1], ["absence_operations",2], ["package_session_entries",2],
  ["attendance_revisions",2], ["attendance_operations",2], ["attendance_records",1],
  ["schedule_recipient_events",1], ["schedule_revisions",1], ["scheduling_operations",1],
  ["session_assignments",2], ["group_training_sessions",1], ["scheduling_coaches",1],
  ["training_areas",1], ["scheduling_age_bands",1], ["audit_logs",7],
  ["payment_outcome_deliveries",1], ["payment_receipts",1], ["payment_outcomes",1],
  ["enrollment_current_package",2], ["package_entitlements",3], ["student_enrollments",2],
  ["enrollment_payments",3], ["enrollment_checkouts",3], ["training_offers",4],
  ["registration_applications",2], ["sign_in_attempts",1], ["sessions",4], ["users",3],
] as const;
const keyFor = (table: string) => table.endsWith("_operations") ? "operationId" : table === "renewal_checkout_context" ? "checkoutId" : table === "enrollment_current_package" ? "enrollmentId" : "id";
const quoted = (name: string) => Prisma.raw(`public."${name.replaceAll('"','""')}"`);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const object = (value: unknown): Row => { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(); return value as Row; };
const instant = (value: unknown) => { if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new Error(); return new Date(value).toISOString(); };
const equal = (a: unknown,b: unknown) => { if (a !== b) throw new Error(); };
const requireTrue = (value: boolean) => { if (!value) throw new Error(); };
let stage = "arguments";

try {
  const args=process.argv.slice(2), apply=args[0]==="--apply", expected=args[1];
  if (args.length && (!apply || args.length!==2 || !expected || !/^[0-9a-f]{64}$/.test(expected))) throw new Error();
  const result=await client.$transaction(async tx=>{
    if (!apply) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL lock_timeout='3s'`;
    stage="fixed disposable identity";
    const identity=await tx.$queryRaw<Array<{db:string;role:string;marker:string}>>`SELECT current_database() AS db,current_user AS role,name AS marker FROM oak_test_control.marker`;
    requireTrue(identity.length===1&&identity[0]?.db==="oak_auth_test"&&identity[0]?.role==="postgres"&&identity[0]?.marker==="oak_auth_test_v1");
    stage="reviewed successful migration history";
    if (apply) await tx.$executeRaw`LOCK TABLE public._prisma_migrations IN SHARE MODE`;
    // Match the repository's reviewed name order, independent of when a baseline was recorded.
    const history=await tx.$queryRaw<Array<{migration_name:string;checksum:string;finished_at:unknown;rolled_back_at:unknown;applied_steps_count:number}>>`SELECT migration_name,checksum,finished_at,rolled_back_at,applied_steps_count FROM public._prisma_migrations ORDER BY migration_name,id`;
    // The normal test preflight accepts successful legacy history and checks current
    // authority. This single older role-cleanup hash is independently gated below;
    // it is not treated as a known original SQL revision or rewritten in history.
    const legacyRoleMigration="20261105090100_remove_legacy_staff";
    let verifyLegacyRoleState=false;
    const migrationIssues: Array<{migration:string;issues:string[]}> = [];
    if(history.length!==REVIEWED_MIGRATIONS.length) migrationIssues.push({migration:"inventory",issues:[`expected ${REVIEWED_MIGRATIONS.length} rows; found ${history.length}`]});
    for (const [i,row] of history.entries()) {
      const known=(REVIEWED_MIGRATIONS as readonly string[]).includes(row.migration_name),issues:string[]=[];
      if(!known)issues.push("not in reviewed manifest");
      if(row.migration_name!==REVIEWED_MIGRATIONS[i])issues.push("not at expected manifest position");
      if(!row.finished_at)issues.push("not finished");
      if(row.rolled_back_at!==null)issues.push("has rollback metadata");
      if(row.applied_steps_count!==1)issues.push(`applied steps ${row.applied_steps_count}; expected 1`);
      if(known&&!matchesMigrationLineEndings(readFileSync(new URL(`../prisma/migrations/${row.migration_name}/migration.sql`,import.meta.url)),row.checksum)){
        if(row.migration_name===legacyRoleMigration&&/^[0-9a-f]{64}$/.test(row.checksum))verifyLegacyRoleState=true;
        else issues.push("checksum differs from repository SQL even with LF/CRLF equivalence");
      }
      if(issues.length)migrationIssues.push({migration:known?row.migration_name:"unreviewed migration",issues});
    }
    if(migrationIssues.length){console.error(JSON.stringify({migrationReview:migrationIssues},null,2));throw new Error();}
    if(verifyLegacyRoleState){
      stage="exact current legacy-role security state";
      const roles=await tx.$queryRaw<Array<{safe:boolean}>>`SELECT
        (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid='public."Role"'::regtype)=ARRAY['STUDENT','ADMIN']::text[]
        AND (SELECT atttypid='public."Role"'::regtype FROM pg_attribute WHERE attrelid='public.users'::regclass AND attname='role' AND NOT attisdropped)
        AND (SELECT relrowsecurity FROM pg_class WHERE oid='public.users'::regclass)
        AND EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname='oak_auth_owner' AND NOT(r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
          AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)
          AND NOT has_schema_privilege(r.oid,'public','CREATE') AND NOT pg_has_role('oak_runtime',r.oid,'MEMBER') AND NOT pg_has_role('oak_api_test',r.oid,'MEMBER')) AS safe`;
      const functions=await tx.$queryRaw<Array<{name:string;body:string;safe:boolean}>>`SELECT p.proname AS name,p.prosrc AS body,
        pg_get_userbyid(p.proowner)='oak_auth_owner' AND p.prosecdef AND p.pronargs=1
        AND coalesce('search_path=pg_catalog, pg_temp'=ANY(p.proconfig),false)
        AND has_function_privilege('oak_runtime',p.oid,'EXECUTE') AND has_function_privilege('oak_api_test',p.oid,'EXECUTE')
        AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
        AND NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role') AND has_function_privilege(r.oid,p.oid,'EXECUTE')) AS safe
        FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname IN('oak_auth_lookup','oak_set_session_context')`;
      const sql=readFileSync(new URL(`../prisma/migrations/${legacyRoleMigration}/migration.sql`,import.meta.url),"utf8").replace(/\r\n/g,"\n");
      const functionChecks=functions.map(fn=>{const body=new RegExp('CREATE FUNCTION public\\.'+fn.name+'\\([\\s\\S]*?AS \\$fn\\$([\\s\\S]*?)\\$fn\\$;').exec(sql)?.[1];return {name:fn.name,permissionsMatch:fn.safe,sourceMatches:body!==undefined&&fn.body.replace(/\r\n/g,"\n")===body};});
      const policy=await tx.$queryRaw<Array<{safe:boolean;expression:string}>>`SELECT pg_get_expr(polqual,polrelid) AS expression,polcmd='r' AND polpermissive AND polroles=ARRAY['oak_runtime'::regrole::oid]
        AND regexp_replace(pg_get_expr(polqual,polrelid),'[[:space:]()]|public[.]','','g') =
        '"userId"=oak_current_user_idOREXISTSSELECT1FROMusersuWHEREu.id=oak_current_user_idANDu.role=''ADMIN''::"Role"' AS safe
        FROM pg_policy WHERE polrelid='public.audit_logs'::regclass AND polname='audit_self_or_admin_read'`;
      if(!(roles.length===1&&roles[0]?.safe===true&&functionChecks.length===2&&new Set(functionChecks.map(r=>r.name)).size===2&&functionChecks.every(r=>r.permissionsMatch&&r.sourceMatches)&&policy.length===1&&policy[0]?.safe===true)){
        console.error(JSON.stringify({legacyRoleReview:{enumAndOwnerMatch:roles.length===1&&roles[0]?.safe===true,functions:functionChecks,auditPolicy:policy}},null,2));throw new Error();
      }
      console.log("Legacy role-cleanup checksum differs; exact current STUDENT/ADMIN enum, bootstrap source/owner/ACL and audit-read policy passed. History unchanged.");
    }
    const tables=await tx.$queryRaw<Array<{name:string}>>`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN('r','p') AND c.relname<>'_prisma_migrations' ORDER BY c.relname`;
    if (apply) {
      stage="exclusive fixture locks";
      // Catalog-sourced identifiers are quoted, never accepted from CLI input. All tables lock before reading/deleting.
      await tx.$executeRaw(Prisma.sql`LOCK TABLE ${Prisma.join(tables.map(t=>quoted(t.name)))} IN ACCESS EXCLUSIVE MODE`);
    }
    stage="exact closed inventory";
    const snapshot: Record<string,Row[]>={};
    for (const {name} of tables) {
      const rows=await tx.$queryRaw<Array<{row:unknown}>>(Prisma.sql`SELECT to_jsonb(t) AS row FROM ${quoted(name)} t ORDER BY to_jsonb(t)::text COLLATE "C"`);
      snapshot[name]=rows.map(r=>object(r.row));
      equal(rows.length,inventory.find(([table])=>table===name)?.[1]??0);
    }
    const rows=(table:string)=>{const value=snapshot[table];if(!value)throw new Error();return value;};
    const one=(table:string,predicate:(r:Row)=>boolean=()=>true)=>{const found=rows(table).filter(predicate);equal(found.length,1);return found[0]!;};
    for (const [table,count] of inventory) {equal(rows(table).length,count);const ids=rows(table).map(r=>r[keyFor(table)]);requireTrue(ids.every(id=>typeof id==="string"&&uuid.test(id))&&new Set(ids).size===count);}
    stage="synthetic principals and real fixture password";
    const alice=one("users",r=>r.displayName==="Synthetic Alice"),bob=one("users",r=>r.displayName==="Synthetic Bob"),admin=one("users",r=>r.displayName==="Synthetic Administrator");
    for (const user of [alice,bob,admin]) {equal(user.email,`${user.id}@example.test`);equal(user.role,user===admin?"ADMIN":"STUDENT");equal(user.status,"ACTIVE");requireTrue(!!user.emailVerifiedAt&&typeof user.passwordHash==="string");equal(user.passwordHash,alice.passwordHash);}
    requireTrue(await verifyPassword("synthetic-fixture-password-only",String(alice.passwordHash)));
    for (const user of [alice,bob,admin]) equal(rows("sessions").filter(s=>s.userId===user.id).length,user===alice?2:1);
    for (const s of rows("sessions")) {equal(s.revokedAt,null);requireTrue(typeof s.tokenHash==="string"&&/^[0-9a-f]{64}$/.test(s.tokenHash));}
    const attempt=one("sign_in_attempts");equal(attempt.email,alice.email);equal(attempt.ipAddress,"127.0.0.1");equal(attempt.succeeded,true);
    stage="exact first-cycle structural sources";
    const firstOffer=one("training_offers",r=>r.code==="MODULE_1_GROUP");equal(firstOffer.amountDueCentavos,649900);equal(firstOffer.includesUniform,true);
    const firsts=new Map<unknown,{grant:Row;enrollment:Row;checkout:Row}>();
    for (const user of [alice,bob]) {
      const app=one("registration_applications",r=>r.userId===user.id);equal(app.status,"APPROVED");equal(app.stage,"SUBMITTED");equal(app.studentType,"NEW_WHITE_BELT");equal(app.submissionHash,(user===alice?"a":"b").repeat(64));
      const c=one("enrollment_checkouts",r=>r.userId===user.id&&r.purpose==="FIRST");equal(c.applicationId,app.id);equal(c.offerId,firstOffer.id);equal(c.payloadHash,(user===alice?"c":"b").repeat(64));equal(c.amountDueCentavos,649900);
      const p=one("enrollment_payments",r=>r.userId===user.id&&r.purpose==="FIRST");equal(p.checkoutId,c.id);equal(p.reference,user.id);equal(p.canonicalReference,String(user.id).toUpperCase());equal(p.status,"CONFIRMED");equal(p.decisionHash,"d".repeat(64));equal(p.payloadHash,"c".repeat(64));equal(p.decidedBy,admin.id);
      const e=one("student_enrollments",r=>r.userId===user.id);equal(e.paymentId,p.id);equal(e.applicationId,app.id);
      const g=one("package_entitlements",r=>r.userId===user.id&&r.kind==="FIRST");equal(g.enrollmentId,e.id);equal(g.cycleNumber,0);equal(g.totalSessions,10);equal(g.usedSessions,user===alice?1:0);equal(instant(g.startsAt),instant(p.decidedAt));
      requireTrue(Math.abs(Date.parse(String(g.createdAt))-Date.parse(String(g.startsAt))-60*86400000)<5*60000);
      firsts.set(user.id,{grant:g,enrollment:e,checkout:c});
    }
    const original=firsts.get(alice.id)!;
    stage="synthetic session and attendance correction graph";
    const coach=one("scheduling_coaches"),area=one("training_areas"),band=one("scheduling_age_bands"),session=one("group_training_sessions");
    equal(coach.displayName,"Synthetic Coach");equal(area.displayName,"Synthetic Area");equal(band.code,"AGE_6_10");equal(band.minAge,6);equal(band.maxAge,10);
    equal(coach.createdById,admin.id);equal(area.createdById,admin.id);equal(session.coachId,coach.id);equal(session.areaId,area.id);equal(session.ageBandId,band.id);equal(session.state,"PUBLISHED");equal(session.version,1);equal(session.createdById,admin.id);equal(session.updatedById,admin.id);
    equal(Date.parse(String(session.endsAt))-Date.parse(String(session.startsAt)),90*60000);
    requireTrue(Math.abs(Date.parse(String(session.startsAt))-Date.parse(String(original.grant.startsAt))-15*86400000)<5*60000);
    for (const user of [alice,bob]) {const a=one("session_assignments",r=>r.studentId===user.id);equal(a.sessionId,session.id);equal(a.entitlementId,firsts.get(user.id)!.grant.id);equal(a.state,"ACTIVE");equal(a.createdById,admin.id);}
    const assignment=one("session_assignments",r=>r.studentId===alice.id),attendance=one("attendance_records");equal(attendance.assignmentId,assignment.id);equal(attendance.studentId,alice.id);equal(attendance.entitlementId,original.grant.id);equal(attendance.sessionId,session.id);equal(attendance.mark,"PRESENT");equal(attendance.debit,1);equal(attendance.version,2);equal(attendance.absenceEpisodeId,null);
    for (const version of [1,2]) {
      const rev=one("attendance_revisions",r=>r.version===version);equal(rev.attendanceId,attendance.id);equal(rev.studentId,alice.id);equal(rev.actorId,admin.id);equal(rev.entitlementId,original.grant.id);equal(rev.oldMark,version===1?"UNMARKED":"ABSENT");equal(rev.newMark,version===1?"ABSENT":"PRESENT");equal(rev.correctionReason,version===1?null:"Synthetic correction after source review.");
      const entry=one("package_session_entries",r=>r.revisionId===rev.id);equal(entry.attendanceId,attendance.id);equal(entry.entitlementId,original.grant.id);equal(entry.studentId,alice.id);equal(entry.delta,version===1?1:0);
      const op=one("attendance_operations",r=>r.operationId===rev.operationId);equal(op.actorId,admin.id);equal(op.sessionId,session.id);const ack=object(op.receipt);equal(ack.operationId,op.operationId);equal(ack.sessionId,session.id);const changes=ack.changes;requireTrue(Array.isArray(changes)&&changes.length===1);const change=object((changes as unknown[])[0]);equal(change.attendanceId,attendance.id);equal(change.revisionId,rev.id);equal(change.entryId,entry.id);equal(change.mark,version===1?"Absent":"Present");equal(change.medicalCreditState,version===1?null:"Redeemed");
    }
    stage="approved medical source and terminal single redemption";
    const request=one("absence_requests"),decision=one("absence_decisions"),credit=one("medical_carry_credits"),redemption=one("medical_credit_redemptions");
    equal(request.attendanceId,attendance.id);equal(request.studentId,alice.id);equal(request.explanation,"Synthetic medical explanation.");equal(request.state,"APPROVED");equal(request.evidenceId,null);requireTrue(!!request.supersededAt);
    equal(decision.requestId,request.id);equal(decision.decision,"APPROVE_MEDICAL");equal(decision.actorId,admin.id);equal(decision.reason,"Synthetic assessed medical approval.");
    equal(credit.attendanceId,attendance.id);equal(credit.studentId,alice.id);equal(credit.entitlementId,original.grant.id);equal(credit.episodeId,request.episodeId);equal(credit.sourceDecisionId,decision.id);equal(credit.state,"REDEEMED");equal(credit.version,2);
    for (const version of [1,2]) {const r=one("medical_credit_revisions",r=>r.version===version);equal(r.creditId,credit.id);equal(r.attendanceId,attendance.id);equal(r.action,version===1?"EARN":"REDEEM");equal(r.actorId,admin.id);}
    const submit=one("absence_operations",r=>r.kind==="SUBMIT"),approve=one("absence_operations",r=>r.kind==="DECIDE");equal(submit.actorId,alice.id);equal(submit.targetId,attendance.id);equal(submit.operationId,request.operationId);equal(approve.actorId,admin.id);equal(approve.targetId,request.id);equal(approve.operationId,decision.operationId);equal(object(approve.receipt).creditId,credit.id);equal(object(approve.receipt).medicalCreditState,"Available");
    stage="frozen synthetic renewal payment and activation";
    const p=one("enrollment_payments",r=>r.purpose==="RENEWAL"),q=one("enrollment_checkouts",r=>r.purpose==="RENEWAL"),context=one("renewal_checkout_context"),activation=one("renewal_activations"),g=one("package_entitlements",r=>r.kind==="RENEWAL"),image=one("payment_receipts");
    equal(q.userId,alice.id);equal(q.offerCode,"MODULE_1_GROUP_RENEWAL");equal(q.amountDueCentavos,399900);equal(q.includesUniform,false);equal(q.frequency,2);equal(q.availability,"weekday");
    const destination=object(q.destinationSnapshot);equal(destination.mode,"synthetic");for(const method of ["gcash","qrPh"]){equal(object(destination[method]).payeeName,"Synthetic correction fixture");equal(object(destination[method]).assetVersion,(method==="gcash"?"a":"b").repeat(64));}
    for (const [i,code] of ["MODULE_1_GROUP_RENEWAL","MODULE_2_GROUP_RENEWAL","EXPERIENCED_GROUP_RENEWAL"].entries()) {const o=one("training_offers",r=>r.code===code);equal(o.id,`00700000-0000-4000-8000-00000000000${i+1}`);equal(o.amountDueCentavos,399900);equal(o.version,1);equal(o.includesUniform,false);}
    equal(p.userId,alice.id);equal(p.checkoutId,q.id);equal(p.status,"CONFIRMED");equal(p.version,2);equal(p.method,"GCASH");equal(p.amountSentCentavos,399900);requireTrue(typeof p.reference==="string"&&/^CORRECTION-[0-9a-f-]{36}$/.test(p.reference));equal(p.canonicalReference,String(p.reference).toUpperCase());equal(p.decidedBy,admin.id);
    equal(image.id,q.id);equal(image.checkoutId,q.id);equal(image.paymentId,p.id);equal(image.userId,alice.id);equal(image.objectKey,`${alice.id}/${q.id}.png`);equal(image.checksum,"a".repeat(64));equal(image.mimeType,"image/png");equal(image.byteSize,5120);equal(image.width,400);equal(image.height,400);equal(image.state,"READY");equal(image.cleanupPending,false);
    equal(context.checkoutId,q.id);equal(context.predecessorId,original.grant.id);equal(context.enrollmentId,original.enrollment.id);equal(context.userId,alice.id);equal(context.module,1);equal(context.currentPackageVersion,1);
    equal(activation.paymentId,p.id);equal(activation.checkoutId,q.id);equal(activation.userId,alice.id);equal(activation.predecessorId,original.grant.id);equal(activation.successorId,g.id);equal(activation.actorId,admin.id);equal(activation.operationId,p.decisionOperationId);equal(activation.requestHash,p.decisionHash);equal(activation.cycleNumber,1);equal(activation.redeemedSessions,1);
    equal(g.enrollmentId,original.enrollment.id);equal(g.userId,alice.id);equal(g.cycleNumber,1);equal(g.baseSessions,10);equal(g.totalSessions,11);equal(g.redeemedSessions,1);equal(g.usedSessions,0);equal(instant(g.startsAt),instant(activation.confirmedAt));equal(instant(p.decidedAt),instant(activation.confirmedAt));
    const ack=object(activation.receipt),ackActivation=object(ack.activation);equal(ack.operationId,activation.operationId);equal(ack.decision,"CONFIRM");equal(object(ack.payment).id,p.id);equal(ackActivation.id,activation.id);equal(object(ackActivation.package).id,g.id);equal(object(ackActivation.package).totalSessions,11);
    equal(redemption.creditId,credit.id);equal(redemption.attendanceId,attendance.id);equal(redemption.activationId,activation.id);equal(redemption.destinationEntitlementId,g.id);equal(redemption.operationId,activation.operationId);equal(redemption.actorId,admin.id);equal(redemption.revisionId,one("medical_credit_revisions",r=>r.action==="REDEEM").id);
    for (const user of [alice,bob]) {const ptr=one("enrollment_current_package",r=>r.userId===user.id);equal(ptr.enrollmentId,firsts.get(user.id)!.enrollment.id);equal(ptr.entitlementId,user===alice?g.id:firsts.get(user.id)!.grant.id);equal(ptr.cycleNumber,user===alice?1:0);equal(ptr.version,user===alice?2:1);}
    const outcome=one("payment_outcomes"),delivery=one("payment_outcome_deliveries");equal(outcome.paymentId,p.id);equal(outcome.userId,alice.id);equal(outcome.status,"CONFIRMED");equal(delivery.outcomeId,outcome.id);equal(delivery.idempotencyKey,`payment-outcome/${outcome.id}`);equal(delivery.state,"PENDING");equal(delivery.attemptCount,0);for (const key of ["providerId","acceptedAt","leaseId","leaseExpiresAt","firstAttemptAt"])equal(delivery[key],null);
    stage="structural scheduling history and complete audit chain";
    const publish=one("scheduling_operations"),revision=one("schedule_revisions"),event=one("schedule_recipient_events");equal(publish.actorId,admin.id);equal(publish.kind,"PUBLISH");equal(publish.targetId,session.id);equal(publish.requestHash,"a".repeat(64));equal(revision.sessionId,session.id);equal(revision.actorId,admin.id);equal(revision.operationId,publish.operationId);equal(event.recipientId,alice.id);equal(event.assignmentId,assignment.id);equal(event.revisionId,revision.id);equal(event.sessionId,session.id);equal(event.kind,"ASSIGNED");
    const auditExpected: Record<string,{count:number;actor:unknown;target:unknown}>={ATTENDANCE_MARKED:{count:2,actor:admin.id,target:session.id},ABSENCE_EXPLANATION_SUBMITTED:{count:1,actor:alice.id,target:request.id},ABSENCE_REVIEW_DECIDED:{count:1,actor:admin.id,target:request.id},RENEWAL_CHECKOUT_CREATED:{count:1,actor:alice.id,target:q.id},RENEWAL_PAYMENT_SUBMITTED:{count:1,actor:alice.id,target:p.id},RENEWAL_PAYMENT_DECIDED:{count:1,actor:admin.id,target:p.id}};
    const logs=rows("audit_logs");for(const [action,e]of Object.entries(auditExpected)){const matches=logs.filter(r=>r.action===action);equal(matches.length,e.count);for(const r of matches){equal(r.userId,e.actor);equal(r.targetId,e.target);}}
    let head="0".repeat(64);const used=new Set<unknown>();for(let i=0;i<logs.length;i++){const r=logs.filter(r=>r.previousHash===head&&!used.has(r.id));equal(r.length,1);const row=r[0]!;equal(row.currentHash,hash(head+instant(row.timestamp)+String(row.userId)+String(row.action)+String(row.targetEntity)+String(row.targetId)+String(row.payloadHash)));used.add(row.id);head=String(row.currentHash);}
    const fingerprint=hash(JSON.stringify({history,snapshot}));
    if (!apply) return {removed:false,fingerprint};
    stage="unchanged owner-reviewed fingerprint";equal(fingerprint,expected);
    stage="exact reviewed child-first deletion";
    for(const [table,count]of inventory){const ids=rows(table).map(r=>String(r[keyFor(table)]));const removed=await tx.$executeRaw(Prisma.sql`DELETE FROM ${quoted(table)} WHERE ${Prisma.raw(`"${keyFor(table)}"`)}::text IN (${Prisma.join(ids)})`);equal(removed,count);}
    await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
    return {removed:true,fingerprint};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,timeout:60000});
  if(result.removed) console.log("Reviewed interrupted T019 fixture removed by exact fingerprint/IDs. No roles, schema, migration history or shared database changed.");
  else {console.log("Read-only review passed: exact interrupted T019 synthetic source/correction/redemption graph, password, receipts and complete audit chain verified.");console.log(JSON.stringify({nonemptyTables:inventory.map(([table,count])=>({table,count}))},null,2));console.log(`Fingerprint: ${result.fingerprint}`);console.log("Nothing deleted. Stop all test runners; explicit --apply with this unchanged fingerprint is required.");}
} catch {
  console.error(`T019 local fixture recovery refused at ${stage}. No changes committed. Do not reset or broaden the target/filters.`);process.exitCode=1;
} finally {await client.$disconnect();}
