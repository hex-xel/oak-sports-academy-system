import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { schedulingFixture } from "./helpers.js";
import { renewalFoundationFixture } from "../enrollment/renewal-foundation.helpers.js";
import { changeModuleProgress } from "../../src/modules/enrollment/module-progress.service.js";
import { readModule3Schedule, readModule3ScheduleEvents } from "../../src/modules/scheduling/module-3-scheduling.js";
import {recordModule3Checklist,recoverModuleChecklist,readAdminModule3Checklist,readOwnModuleNextStep,chooseOwnModuleNextStep,recoverOwnModuleNextStep} from "../../src/modules/enrollment/module-checklist.service.js";
import {getRenewalEligibility,createRenewalCheckout,decideRenewalPayment} from "../../src/modules/enrollment/renewal.service.js";
import {getStudentHome} from "../../src/modules/student-home/student-home.service.js";
import {readModule3,ownBeltEvaluationApplication,reviewBeltEvaluationApplication} from "../../src/modules/enrollment/module-3.service.js";

const fixture = createSecurityDatabase();
const rollback = new Error("Rollback closed Module 3 write checkpoint");
async function scoped(work: (tx: Prisma.TransactionClient) => Promise<void>, user = fixture.actor.id) {
  const token = (await createSession(user, {}, fixture.runtime)).sessionToken;
  await expect(fixture.admin.$transaction(async tx => {
    const hash = createHash("sha256").update(token).digest("hex");
    await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${hash})`;
    await work(tx); throw rollback;
  })).rejects.toBe(rollback);
}
async function write(tx: Prisma.TransactionClient, body: unknown, action = "SAVE", target: string | null = null, version = 0, operation: string = randomUUID()) {
  const rows = await tx.$queryRaw<Array<{ result: { outcome: string; receipt?: { sessionId: string; version: number; status: string } } }>>`
    SELECT public.oak_module_3_schedule_write(${operation}::uuid,${target}::uuid,${version}::integer,${action},${JSON.stringify(body)}::jsonb) AS result`;
  return rows[0]!.result;
}
async function payload() {
  const source = await schedulingFixture(fixture);
  const startsAt = new Date(Date.now() + 3 * 86_400_000), endsAt = new Date(startsAt.getTime() + 60 * 60_000);
  for (const resource of [{ coachId: source.coach.id }, { areaId: source.area.id }]) {
    await fixture.admin.schedulingAvailability.create({ data: { id: source.owned("scheduling_availability"), ...resource,
      startsAt: new Date(startsAt.getTime() - 60_000), endsAt: new Date(endsAt.getTime() + 60_000), createdById: fixture.actor.id } });
  }
  return { startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), areaId: source.area.id, ageBandId: source.band.id,
    capacity: 10, applicationIds: [] as string[] };
}

describe("Module 3 booking mutation checkpoint", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());
  it("grants the validated mutation but keeps the exact-member helper private", async () => {
    expect(await fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`SELECT public.oak_module_3_schedule_write(NULL,NULL,0,'SAVE','{}') AS result`))
      .toEqual([{ result: { outcome: "INVALID" } }]);
    await expect(fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`SELECT * FROM public.oak_module_3_schedule_member(NULL,now(),NULL)`)).rejects.toThrow();
  });
  it("saves an incomplete draft, replays only its original intent and rejects stale changes", async () => {
    const body = await payload(); const operation = randomUUID();
    await scoped(async tx => {
      const saved = await write(tx, body, "SAVE", null, 0, operation);
      expect(saved.outcome).toBe("OK"); expect(saved.receipt).toMatchObject({ version: 1, status: "DRAFT" });
      expect(await write(tx, body, "SAVE", null, 0, operation)).toEqual(saved);
      expect((await write(tx, { ...body, capacity: 9 }, "SAVE", null, 0, operation)).outcome).toBe("CONFLICT");
      expect((await write(tx, body, "SAVE", saved.receipt!.sessionId, 0)).outcome).toBe("CONFLICT");
      await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
    });
    expect(await fixture.admin.$queryRaw`SELECT id FROM public.module_3_sessions`).toEqual([]);
  });
  it("cannot publish an empty draft and cancels it with an immutable replay receipt", async () => {
    const body = await payload();
    await scoped(async tx => {
      const saved = await write(tx, body); const target = saved.receipt!.sessionId;
      expect((await write(tx, { ...body, confirmed: true }, "PUBLISH", target, 1)).outcome).toBe("CAPACITY");
      const intent = { reason: "Synthetic cancellation", confirmed: true }; const operation = randomUUID();
      const cancelled = await write(tx, intent, "CANCEL", target, 1, operation);
      expect(cancelled.receipt).toMatchObject({ status: "CANCELLED", version: 2 });
      expect(await write(tx, intent, "CANCEL", target, 1, operation)).toEqual(cancelled);
      expect((await write(tx, body, "SAVE", target, 2)).outcome).toBe("CONFLICT");
    });
  });
  it("refuses unknown applications and malformed requests without payment/accounting writes", async () => {
    const body = await payload(); const before = await fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } });
    await scoped(async tx => {
      expect((await write(tx, { ...body, applicationIds: [randomUUID()] })).outcome).toBe("INELIGIBLE");
      for (const patch of [{ capacity: 11 }, { endsAt: body.startsAt }, { startsAt: "bad date" }, { fee: 3999 }]) {
        expect((await write(tx, { ...body, ...patch })).outcome).toBe("INVALID");
      }
    });
    expect(await fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } })).toEqual(before);
    expect(await fixture.admin.attendanceRecord.count()).toBe(0);
  });
  it("rechecks the time cutoff after waiting for the scheduling lock", async () => {
    const body = await payload();
    const startsAt = new Date(Date.now()+1500), endsAt = new Date(startsAt.getTime()+60_000);
    let ready!: () => void, release!: () => void;
    const locked = new Promise<void>(done => { ready=done; }); const hold = new Promise<void>(done => { release=done; });
    const blocker = fixture.admin.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0))`;
      ready(); await hold;
    });
    await locked;
    try {
      const pending = scoped(async tx => {
        expect((await write(tx,{...body,startsAt:startsAt.toISOString(),endsAt:endsAt.toISOString()})).outcome).toBe("INVALID");
      });
      await new Promise(done => setTimeout(done,1700)); release(); await blocker; await pending;
    } finally { release(); await blocker; }
  });
  it("publishes a qualified roster without charges and preserves own immutable change history", async () => {
    const body = await payload();
    await scoped(async tx => {
      const applications: string[] = [];
      const template = await tx.user.findUniqueOrThrow({ where: { id: fixture.alice.id } });
      for (let i = 0; i < 4; i++) {
        const id = randomUUID();
        await tx.user.create({ data: { id, email: `${id}@example.test`, displayName: `Synthetic evaluation ${i}`,
          role: "STUDENT", status: "ACTIVE", emailVerifiedAt: new Date(), passwordHash: template.passwordHash } });
        // All three synthetic accounts share this fixture's existing Group offer; its code is unique.
        const sourceClient = new Proxy(tx, { get(target, property) {
          if (property !== "trainingOffer") return Reflect.get(target, property);
          return new Proxy(tx.trainingOffer, { get(delegate, method) {
            if (method !== "create") return Reflect.get(delegate, method);
            return async () => tx.trainingOffer.findUniqueOrThrow({ where: { code: "MODULE_1_GROUP" } });
          } });
        } });
        const local = { ...fixture, admin: sourceClient as unknown as typeof fixture.admin, alice: { id, displayName: `Synthetic evaluation ${i}` } };
        const helpers = renewalFoundationFixture(local); const source = await helpers.source();
        const complete = { operationId: randomUUID(), expectedVersion: 1, confirmed: true, assessmentNote: "Synthetic evaluated completion" };
        await changeModuleProgress(tx, id, "1", complete, "COMPLETE");
        const quote = await helpers.quote(tx, source, { module2Offer: true, module: 2, progressVersion: 2 });
        await helpers.activate(tx, source, quote, await helpers.claim(tx, quote),0,new Date(Date.now()-40*86400000));
        await changeModuleProgress(tx, id, "2", { ...complete, operationId: randomUUID() }, "COMPLETE");
        const enrollment = await tx.studentEnrollment.findUniqueOrThrow({ where: { id: source.enrollmentId } });
        await tx.registrationApplication.update({ where: { id: enrollment.applicationId }, data: { status: "ENROLLED" } });
        await tx.studentProfile.create({ data: { applicationId: enrollment.applicationId, firstName: "Synthetic", surname: `Evaluation ${i}`,
          gender: "female", dateOfBirth: new Date("2018-01-01"), ageAtSubmission: 8, mobile: "9170000000",
          houseAndLot: "Synthetic", barangay: "Synthetic", municipality: "Taguig", province: "Metro Manila", validIdType: "school-id",
          guardianName: "Synthetic Guardian", guardianRelationship: "parent", guardianOccupation: "Synthetic", guardianContact: "9170000000" } });
        const application = randomUUID(); applications.push(application);
        await tx.$executeRaw`INSERT INTO public.belt_evaluation_applications(id,enrollment_id,student_id,reviewed_at,reviewed_by)
          VALUES(${application}::uuid,${source.enrollmentId}::uuid,${id}::uuid,clock_timestamp(),${fixture.actor.id}::uuid)`;
        const eligible = await tx.$queryRaw<Array<{ studentId: string }>>`SELECT * FROM public.oak_module_3_schedule_member(${application}::uuid,${new Date(body.startsAt)},${body.ageBandId}::uuid)`;
        expect(eligible.map(row => row.studentId)).toEqual([id]);
      }
      const packages = await tx.packageEntitlement.findMany({ orderBy: { id: "asc" } });
      const payments = await tx.enrollmentPayment.count();
      const saved = await write(tx, { ...body, applicationIds: applications });
      expect(saved.outcome).toBe("OK");
      const published = await write(tx, { ...body, applicationIds: applications, confirmed: true }, "PUBLISH", saved.receipt!.sessionId, 1);
      expect(published).toMatchObject({ outcome: "OK", receipt: { status: "PUBLISHED", version: 2 } });
      await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
      // Different resources must not allow the same Student to attend two evaluations at once.
      await tx.$executeRaw`SAVEPOINT participant_conflict`;
      await tx.$executeRaw`SET CONSTRAINTS ALL DEFERRED`;
      const otherCoach = await tx.schedulingCoach.create({ data: { id: randomUUID(), displayName: "Synthetic other coach", createdById: fixture.actor.id } });
      const otherArea = await tx.trainingArea.create({ data: { id: randomUUID(), displayName: "Synthetic other area", createdById: fixture.actor.id } });
      const duplicate = randomUUID();
      await tx.$executeRaw`INSERT INTO public.module_3_sessions(id,age_band_id,age_band_version,coach_id,area_id,starts_at,ends_at,capacity,display_snapshot,created_by,updated_by)
        SELECT ${duplicate}::uuid,age_band_id,age_band_version,${otherCoach.id}::uuid,${otherArea.id}::uuid,starts_at,ends_at,capacity,
          ${JSON.stringify({ coachName: otherCoach.displayName, areaName: otherArea.displayName })}::jsonb,created_by,updated_by
        FROM public.module_3_sessions WHERE id=${saved.receipt!.sessionId}::uuid`;
      await tx.$executeRaw`INSERT INTO public.module_3_session_members(session_id,application_id,student_id,enrollment_id)
        SELECT ${duplicate}::uuid,application_id,student_id,enrollment_id FROM public.module_3_session_members
        WHERE session_id=${saved.receipt!.sessionId}::uuid LIMIT 1`;
      await expect(tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`).rejects.toMatchObject({ meta: { code: "23P01" } });
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT participant_conflict`;
      const [context] = await tx.$queryRaw<Array<{ hash: string }>>`SELECT current_setting('oak.session_hash') AS hash`;
      const [owner] = await tx.$queryRaw<Array<{ id: string }>>`SELECT student_id AS id FROM public.module_3_session_members WHERE session_id=${saved.receipt!.sessionId}::uuid ORDER BY student_id LIMIT 1`;
      const studentHash = createHash("sha256").update(randomUUID()).digest("hex");
      await tx.$executeRaw`INSERT INTO public.sessions(id,"tokenHash","userId","createdAt","lastActivityAt","idleExpiresAt","expiresAt")
        VALUES(${randomUUID()}::uuid,${studentHash},${owner!.id}::uuid,clock_timestamp() AT TIME ZONE 'UTC',clock_timestamp() AT TIME ZONE 'UTC',
          (clock_timestamp() AT TIME ZONE 'UTC')+interval '30 minutes',(clock_timestamp() AT TIME ZONE 'UTC')+interval '8 hours')`;
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${studentHash})`;
      const own = await readModule3Schedule(tx,true,{from:body.startsAt,to:body.endsAt},owner!.id);
      expect(own.studentId).toBe(owner!.id); expect(own.items).toHaveLength(1);
      expect(own.items[0]).toMatchObject({id:saved.receipt!.sessionId,roster:null,membership:"ACTIVE",status:"PUBLISHED"});
      expect(JSON.stringify(own)).not.toContain(applications[0]);
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${context!.hash})`;
      const adminView = await readModule3Schedule(tx,false,{from:body.startsAt,to:body.endsAt});
      expect(adminView.items[0]?.roster).toHaveLength(4);
      expect(adminView.items[0]?.roster?.every(member => typeof member.studentName === "string" && member.studentName.length > 0)).toBe(true);
      expect(await tx.packageEntitlement.findMany({ orderBy: { id: "asc" } })).toEqual(packages);
      expect(await tx.enrollmentPayment.count()).toBe(payments);
      expect(await tx.attendanceRecord.count()).toBe(0);
      const [count] = await tx.$queryRaw<Array<{n:number}>>`SELECT count(*)::integer AS n FROM public.module_3_schedule_events`;
      expect(count?.n).toBe(4);
      // Exact replay must not emit a second set of notifications.
      const operation = await tx.$queryRaw<Array<{id:string}>>`SELECT operation_id AS id FROM public.module_3_schedule_operations WHERE session_id=${saved.receipt!.sessionId}::uuid AND action='PUBLISH'`;
      await write(tx,{...body,applicationIds:applications,confirmed:true},"PUBLISH",saved.receipt!.sessionId,1,operation[0]!.id);
      expect(await tx.$queryRaw`SELECT count(*)::integer AS n FROM public.module_3_schedule_events`).toEqual([{n:4}]);
      const shifted = {...body,startsAt:new Date(Date.parse(body.startsAt)+60_000).toISOString(),applicationIds:applications,confirmed:true,reason:"Synthetic time change"};
      expect((await write(tx,shifted,"SAVE",saved.receipt!.sessionId,2)).outcome).toBe("OK");
      expect((await write(tx,{...shifted,applicationIds:applications.slice(1),reason:"Synthetic roster change"},"SAVE",saved.receipt!.sessionId,3)).outcome).toBe("OK");
      expect(await tx.$queryRaw`SELECT count(*)::integer AS n FROM public.module_3_schedule_events WHERE kind='Removed'`).toEqual([{n:1}]);
      // Rollback-only elapsed source isolates checklist writes from scheduling's future-only editor.
      const elapsedStart=new Date(Date.now()-3*86400000),elapsedEnd=new Date(elapsedStart.getTime()+3600000);
      await tx.$executeRaw`UPDATE public.module_3_sessions SET starts_at=${elapsedStart},ends_at=${elapsedEnd} WHERE id=${saved.receipt!.sessionId}::uuid`;
      const targets=await tx.$queryRaw<Array<{id:string}>>`SELECT student_id AS id FROM public.module_3_session_members
        WHERE session_id=${saved.receipt!.sessionId}::uuid AND state='ACTIVE' ORDER BY student_id LIMIT 2`;
      if(!await tx.trainingOffer.findUnique({where:{code:"EXPERIENCED_ELITE_RENEWAL"}})){
        await tx.trainingOffer.create({data:{id:randomUUID(),code:"EXPERIENCED_ELITE_RENEWAL",purpose:"RENEWAL",studentType:"EXPERIENCED",amountDueCentavos:399900,includesUniform:false,classMinutes:60}});
      }
      const repeatApplications:string[]=[];
      for(const [index,target] of targets.entries()){
        const editor=await readAdminModule3Checklist(tx,target.id);
        expect(editor).toMatchObject({studentId:target.id,version:0,canRecord:true,hasMore:false});
        expect(editor.appointments).toHaveLength(1);
        expect(editor.appointments[0]).toMatchObject({id:saved.receipt!.sessionId,version:4});
        expect(JSON.stringify(editor)).not.toContain("applicationId");
        const op=randomUUID(),outcome=index===0 ? "Passed" : "Needs improvement";
        const record=async(result=outcome)=>{
          const [row]=await tx.$queryRaw<Array<{value:{outcome:string;attemptId?:string;attempt?:number;replayed?:boolean}}>>`
            SELECT public.oak_module_3_checklist_record(${target.id}::uuid,${op}::uuid,0,
              ${saved.receipt!.sessionId}::uuid,4,'2026-11-21-v1',ARRAY[]::text[],${result},NULL,true) AS value`;
          return row!.value;
        };
        const result=await record();expect(result).toMatchObject({outcome:"OK",attempt:1,replayed:false});
        expect(await record()).toMatchObject({outcome:"OK",attemptId:result.attemptId,replayed:true});
        expect((await record(index===0 ? "Needs improvement" : "Passed")).outcome).toBe("CONFLICT");
        expect(await tx.$queryRaw`SELECT result FROM public.module_checklist_attempts WHERE id=${result.attemptId}::uuid`).toEqual([{result:outcome}]);
        expect(await tx.$queryRaw`SELECT count(*)::integer AS n FROM public.module_checklist_notifications WHERE "attemptId"=${result.attemptId}::uuid`).toEqual([{n:1}]);
        expect(await tx.$queryRaw`SELECT "evaluationId" IS NOT NULL AS linked FROM public.module_checklist_appointments WHERE "attemptId"=${result.attemptId}::uuid`).toEqual([{linked:true}]);
        await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
        try{
          const receipt=await recordModule3Checklist(tx,target.id,{operationId:op,expectedVersion:0,module:3,
            appointmentId:saved.receipt!.sessionId,appointmentVersion:4,checklistVersion:"2026-11-21-v1",
            demonstratedCriterionIds:[],result:outcome,confirmed:true});
          expect(receipt).toEqual({operationId:op,studentId:target.id,module:3,attemptId:result.attemptId,attempt:1});
          expect(await recoverModuleChecklist(tx,op)).toEqual(receipt);
          const refreshed=await readAdminModule3Checklist(tx,target.id);
          expect(refreshed).toMatchObject({version:1,canRecord:false,appointments:[]});
        }finally{await tx.$executeRaw`RESET ROLE`;}
        const choiceHash=createHash("sha256").update(randomUUID()).digest("hex");
        await tx.$executeRaw`INSERT INTO public.sessions(id,"tokenHash","userId","createdAt","lastActivityAt","idleExpiresAt","expiresAt")
          VALUES(${randomUUID()}::uuid,${choiceHash},${target.id}::uuid,clock_timestamp() AT TIME ZONE 'UTC',clock_timestamp() AT TIME ZONE 'UTC',
          (clock_timestamp() AT TIME ZONE 'UTC')+interval '30 minutes',(clock_timestamp() AT TIME ZONE 'UTC')+interval '8 hours')`;
        await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${choiceHash})`;
        await tx.$executeRaw`SET LOCAL ROLE oak_runtime`;
        try{
          expect(await readOwnModuleNextStep(tx,result.attemptId!)).toMatchObject({canChoose:true,version:0,choice:null});
          const repeat={operationId:randomUUID(),expectedVersion:0,choice:"repeat",confirmed:true};
          const first=await chooseOwnModuleNextStep(tx,result.attemptId!,repeat);
          expect(first).toMatchObject({studentId:target.id,choice:"repeat",version:1});
          expect(await chooseOwnModuleNextStep(tx,result.attemptId!,repeat)).toEqual(first);
          expect(await recoverOwnModuleNextStep(tx,repeat.operationId)).toEqual(first);
          await chooseOwnModuleNextStep(tx,result.attemptId!,{operationId:randomUUID(),expectedVersion:1,choice:"proceed",confirmed:true});
          expect(await readOwnModuleNextStep(tx,result.attemptId!)).toMatchObject({version:2,choice:{choice:"proceed"}});
          expect(await chooseOwnModuleNextStep(tx,result.attemptId!,repeat)).toEqual(first);
        }finally{await tx.$executeRaw`RESET ROLE`;await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${context!.hash})`;}
        const [transition]=await tx.$queryRaw<Array<{value:Record<string,unknown>|null}>>`SELECT public.oak_module_regular_transition_source(${target.id}::uuid) AS value`;
        expect(transition?.value).toMatchObject({studentId:target.id,attemptId:result.attemptId,choiceVersion:2,result:outcome,destination:"REGULAR"});
        const regularCheckout=randomUUID(),regularOperation=randomUUID();
        await tx.$executeRaw`SET CONSTRAINTS ALL DEFERRED`;
        // Structural quote under rollback: does not claim that the public checkout accepts a transition yet.
        await tx.$executeRaw`INSERT INTO public.enrollment_checkouts(id,"userId",purpose,"applicationId","offerId","offerVersion","offerCode","studentType","amountDueCentavos","includesUniform","paidSessions","bonusSessions","classMinutes",frequency,availability,program,"destinationSnapshot","operationId","payloadHash")
          SELECT ${regularCheckout}::uuid,e."userId",'RENEWAL',e."applicationId",o.id,o.version,o.code,o."studentType",o."amountDueCentavos",false,8,2,90,2,'weekday','kyorugi',c."destinationSnapshot",${regularOperation}::uuid,${"a".repeat(64)}
          FROM public.student_enrollments e JOIN public.enrollment_payments p ON p.id=e."paymentId"
          JOIN public.enrollment_checkouts c ON c.id=p."checkoutId" CROSS JOIN public.training_offers o
          WHERE e."userId"=${target.id}::uuid AND o.code='EXPERIENCED_GROUP_RENEWAL'`;
        await tx.$executeRaw`INSERT INTO public.renewal_checkout_context("checkoutId","userId","enrollmentId","predecessorId","predecessorCycle","currentPackageVersion","progressVersion",module,"operationId","requestHash")
          SELECT ${regularCheckout}::uuid,ptr."userId",ptr."enrollmentId",ptr."entitlementId",ptr."cycleNumber",ptr.version,
           (1+(SELECT count(*) FROM public.module_progress_revisions r WHERE r."enrollmentId"=ptr."enrollmentId" AND r."userId"=ptr."userId"))::integer,NULL,${regularOperation}::uuid,${"a".repeat(64)}
          FROM public.enrollment_current_package ptr WHERE ptr."userId"=${target.id}::uuid`;
        await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${choiceHash})`;
        expect(await tx.$queryRaw`SELECT public.oak_module_regular_quote_bind(${regularCheckout}::uuid) AS bound`).toEqual([{bound:true}]);
        expect(await tx.$queryRaw`SELECT public.oak_module_regular_quote_bind(${regularCheckout}::uuid) AS bound`).toEqual([{bound:true}]);
        expect(await tx.$queryRaw`SELECT "choiceVersion" AS version,destination FROM public.module_regular_quote_sources WHERE "checkoutId"=${regularCheckout}::uuid`).toEqual([{version:2,destination:"REGULAR"}]);
        const renewal=await getRenewalEligibility(tx);
        expect(renewal).toMatchObject({regularTransitionAvailable:true,eligibility:{eligible:true}});
        expect(renewal.offers.map(item=>item.code)).toEqual(outcome==="Passed"?["EXPERIENCED_GROUP_RENEWAL","EXPERIENCED_ELITE_RENEWAL"]:["EXPERIENCED_GROUP_RENEWAL"]);
        const selectedCode=outcome==="Passed"?"EXPERIENCED_ELITE_RENEWAL":"EXPERIENCED_GROUP_RENEWAL";
        const offer=renewal.offers.find(item=>item.code===selectedCode)!;
        const [destination]=await tx.$queryRaw<Array<{value:unknown}>>`SELECT "destinationSnapshot" AS value FROM public.enrollment_checkouts WHERE id=${regularCheckout}::uuid`;
        const quoteIntent={operationId:randomUUID(),offerId:offer.id,offerVersion:offer.version,expectedCurrentPackageVersion:renewal.currentPackageVersion!,
          expectedProgressVersion:renewal.progressVersion,frequency:2,availability:"weekday",program:"kyorugi"};
        const actualQuote=await createRenewalCheckout(tx,quoteIntent,destination!.value as import("@oak/shared").PaymentDestinationSnapshot);
        expect(actualQuote).toMatchObject({module:null,program:"kyorugi",offer:{code:selectedCode}});
        expect(await tx.$queryRaw`SELECT "choiceVersion" AS version FROM public.module_regular_quote_sources WHERE "checkoutId"=${actualQuote.id}::uuid`).toEqual([{version:2}]);
        expect(await tx.$queryRaw`SELECT public.oak_module_regular_quote_current(${actualQuote.id}::uuid) AS valid`).toEqual([{valid:true}]);
        const pendingTransition=await renewalFoundationFixture(fixture).claim(tx,{id:actualQuote.id,userId:target.id,offerId:offer.id,amount:offer.amountDueCentavos});
        await tx.$executeRaw`SAVEPOINT successful_regular_transition`;
        await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${context!.hash})`;
        const decision={operationId:randomUUID(),expectedVersion:1,decision:"CONFIRM",confirmed:true};
        const confirmed=await decideRenewalPayment(tx,pendingTransition,decision);
        expect(confirmed).toMatchObject({decision:"CONFIRM",activation:{package:{module:null,program:"kyorugi",totalSessions:10}}});
        expect(await decideRenewalPayment(tx,pendingTransition,decision)).toEqual(confirmed);
        await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${choiceHash})`;
        const student=await tx.user.findUniqueOrThrow({where:{id:target.id}});
        const home=await getStudentHome(tx,student);
        expect(home).toMatchObject({student:{studentType:"experienced"},trainingPackage:{availability:"recorded",value:{studentType:"experienced",offerCode:selectedCode}}});
        expect((await getRenewalEligibility(tx)).offers.map(item=>item.code)).toEqual(["EXPERIENCED_GROUP_RENEWAL","EXPERIENCED_ELITE_RENEWAL"]);
        await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${context!.hash})`;
        const begins=new Date(Date.now()+3*86400000);begins.setUTCHours(1,0,0,0);while([0,6].includes(begins.getUTCDay()))begins.setUTCDate(begins.getUTCDate()+1);
        const ends=new Date(begins.getTime()+(outcome==="Passed"?60:90)*60000);
        const [candidate]=await tx.$queryRaw<Array<{value:{eligible:boolean;reason?:string}}>>`SELECT public.oak_schedule_typed_candidate(${target.id}::uuid,${begins},${ends},${body.ageBandId}::uuid,'EXPERIENCED'::public."RegistrationStudentType",'kyorugi',NULL,clock_timestamp(),${outcome==="Passed"?"ELITE":"GROUP"}) AS value`;
        expect(candidate?.value).toMatchObject({eligible:true});
        expect(await tx.$queryRaw`SELECT a."studentType" AS type FROM public.student_enrollments e JOIN public.registration_applications a ON a.id=e."applicationId" WHERE e."userId"=${target.id}::uuid`).toEqual([{type:"NEW_WHITE_BELT"}]);
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT successful_regular_transition`;
        // Latest preference, rather than any earlier proceed event, controls new transition eligibility.
        await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${choiceHash})`;
        await chooseOwnModuleNextStep(tx,result.attemptId!,{operationId:randomUUID(),expectedVersion:2,choice:"repeat",confirmed:true});
        expect(await tx.$queryRaw`SELECT public.oak_module_regular_transition_source(${target.id}::uuid) AS value`).toEqual([{value:null}]);
        expect(await tx.$queryRaw`SELECT public.oak_module_regular_quote_current(${actualQuote.id}::uuid) AS valid`).toEqual([{valid:false}]);
        expect(await createRenewalCheckout(tx,quoteIntent,destination!.value as import("@oak/shared").PaymentDestinationSnapshot)).toEqual(actualQuote);
        expect(await tx.$queryRaw`SELECT public.oak_module_regular_quote_bind(${regularCheckout}::uuid) AS bound`).toEqual([{bound:true}]);
        expect(await tx.$queryRaw`SELECT "choiceVersion" AS version FROM public.module_regular_quote_sources WHERE "checkoutId"=${regularCheckout}::uuid`).toEqual([{version:2}]);
        await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${context!.hash})`;
        const [preview]=await tx.$queryRaw<Array<{value:{preview:{canConfirm:boolean}}}>>`SELECT public.oak_renewal_decision_preview(${pendingTransition}::uuid) AS value`;
        expect(preview?.value.preview.canConfirm).toBe(false);
        expect(await tx.$queryRaw`SELECT public.oak_renewal_decide(${pendingTransition}::uuid,${randomUUID()}::uuid,1,'CONFIRM',true,NULL) AS value`).toEqual([{value:{outcome:"CONFLICT"}}]);
        expect(await readModule3(tx,target.id)).toMatchObject({eligible:true,version:1});
        // Previous reviewed applications cannot be recycled for a new assessment cycle.
        const previousApplication=await tx.$queryRaw<Array<{id:string}>>`SELECT application_id AS id FROM public.module_3_session_members WHERE session_id=${saved.receipt!.sessionId}::uuid AND student_id=${target.id}::uuid`;
        expect(await tx.$queryRaw`SELECT * FROM public.oak_module_3_schedule_member(${previousApplication[0]!.id}::uuid,${begins},${body.ageBandId}::uuid)`).toEqual([]);
        await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${choiceHash})`;
        const application=await ownBeltEvaluationApplication(tx,true) as {eligible:boolean;pending:{id:string}};
        expect(application.eligible).toBe(true);expect(application.pending.id).not.toBe(previousApplication[0]!.id);
        expect(await ownBeltEvaluationApplication(tx,true)).toEqual(application);
        await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${context!.hash})`;
        expect(await tx.$queryRaw`SELECT * FROM public.oak_module_3_schedule_member(${application.pending.id}::uuid,${begins},${body.ageBandId}::uuid)`).toEqual([]);
        await reviewBeltEvaluationApplication(tx,application.pending.id);
        repeatApplications.push(application.pending.id);
        await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${choiceHash})`;
        expect(await ownBeltEvaluationApplication(tx,false)).toMatchObject({eligible:false,pending:null,reviewed:{id:application.pending.id}});
        await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${context!.hash})`;
        expect(await tx.$queryRaw`SELECT * FROM public.oak_module_3_schedule_member(${application.pending.id}::uuid,${begins},${body.ageBandId}::uuid)`).toMatchObject([{studentId:target.id,applicationId:application.pending.id}]);
      }
      expect(await tx.packageEntitlement.findMany({orderBy:{id:"asc"}})).toEqual(packages);
      expect(await tx.attendanceRecord.count()).toBe(0);
      expect(await tx.$queryRaw`SELECT count(*)::integer AS n FROM public.yellow_belt_promotions`).toEqual([{n:0}]);
      await tx.$executeRaw`UPDATE public.module_3_sessions SET starts_at=${new Date(shifted.startsAt)},ends_at=${new Date(shifted.endsAt)} WHERE id=${saved.receipt!.sessionId}::uuid`;
      expect((await write(tx,{reason:"Synthetic cancellation",confirmed:true},"CANCEL",saved.receipt!.sessionId,4)).outcome).toBe("OK");
      expect(await tx.$queryRaw`SELECT count(*)::integer AS n FROM public.module_3_schedule_events WHERE kind='Cancelled'
        AND student_id=(SELECT student_id FROM public.belt_evaluation_applications WHERE id=${applications[0]}::uuid)`).toEqual([{n:0}]);
      const original = await tx.$queryRaw<Array<{value:{startsAt:string}}>>`SELECT after_snapshot AS value FROM public.module_3_schedule_events WHERE kind='Assigned' LIMIT 1`;
      expect(original[0]?.value.startsAt).toBe(body.startsAt);
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${studentHash})`;
      const notices = await readModule3ScheduleEvents(tx,owner!.id,{limit:2});
      expect(notices.items).toHaveLength(2); expect(notices.nextCursor).toBe(notices.items.at(-1)?.id);
      const older = await readModule3ScheduleEvents(tx,owner!.id,{limit:20,cursor:notices.nextCursor!});
      expect(older.items.at(-1)?.kind).toBe("Assigned");
      expect(JSON.stringify(notices)).not.toContain("studentName"); expect(JSON.stringify(notices)).not.toContain("applicationId");
      const ownHistory = [...notices.items,...older.items];
      expect(ownHistory.map(item => item.kind)).toContain("Changed");
      expect(new Set(ownHistory.map(item => item.id)).size).toBe(ownHistory.length);
      const [foreignNotice] = await tx.$queryRaw<Array<{id:string}>>`SELECT id FROM public.module_3_schedule_events WHERE student_id<>${owner!.id}::uuid LIMIT 1`;
      await expect(readModule3ScheduleEvents(tx,owner!.id,{cursor:foreignNotice!.id})).rejects.toMatchObject({code:"SCHEDULE_CONFLICT"});
      await tx.$queryRaw`SELECT * FROM public.oak_set_session_context(${context!.hash})`;
      const [remaining]=await tx.$queryRaw<Array<{id:string}>>`SELECT application_id AS id FROM public.module_3_session_members
        WHERE session_id=${saved.receipt!.sessionId}::uuid AND NOT(student_id=ANY(${targets.map(item=>item.id)}::uuid[]))
        AND application_id<>${applications[0]}::uuid LIMIT 1`;
      const repeatBody={...body,applicationIds:[...repeatApplications,remaining!.id]};
      const next=await write(tx,repeatBody);
      expect(next.outcome).toBe("OK");
      expect((await write(tx,{...repeatBody,confirmed:true},"PUBLISH",next.receipt!.sessionId,1)).outcome).toBe("OK");
      // Published through real capacity/eligibility checks, then elapsed structurally under rollback only.
      await tx.$executeRaw`UPDATE public.module_3_sessions SET starts_at=${elapsedStart},ends_at=${elapsedEnd} WHERE id=${next.receipt!.sessionId}::uuid`;
      const repeated={operationId:randomUUID(),expectedVersion:1,module:3,appointmentId:next.receipt!.sessionId,appointmentVersion:2,
        checklistVersion:"2026-11-21-v1",demonstratedCriterionIds:["questions"],result:"Needs improvement",confirmed:true};
      const second=await recordModule3Checklist(tx,targets[0]!.id,repeated);
      expect(second).toMatchObject({module:3,attempt:2});expect(await recordModule3Checklist(tx,targets[0]!.id,repeated)).toEqual(second);
      expect(await tx.$queryRaw`SELECT count(*)::integer AS n FROM public.module_checklist_appointments WHERE "studentId"=${targets[0]!.id}::uuid`).toEqual([{n:2}]);
      expect(await tx.$queryRaw`SELECT count(*)::integer AS n FROM public.module_checklist_notifications WHERE "studentId"=${targets[0]!.id}::uuid AND module=3`).toEqual([{n:2}]);
      expect(await tx.packageEntitlement.findMany({orderBy:{id:"asc"}})).toEqual(packages);
      expect(await tx.attendanceRecord.count()).toBe(0);
    });
  });
});
