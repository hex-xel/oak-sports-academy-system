import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { enrollmentFixture } from "./helpers.js";

const fixture = createSecurityDatabase();
const tables = ["module_progress", "module_progress_operations", "module_progress_revisions"];
type PaidSource = { enrollmentId: string; userId: string; paymentId: string };

async function paidSource(bob = false): Promise<PaidSource> {
  const userId = bob ? fixture.bob.id : fixture.alice.id;
  const seed = await enrollmentFixture(fixture, userId, bob);
  const payment = await fixture.admin.enrollmentPayment.create({ data: { userId, checkoutId: seed.checkout.id,
    method: "GCASH", amountSentCentavos: seed.offer.amountDueCentavos, reference: `MODULE-${userId}`,
    canonicalReference: `MODULE-${userId}`.toUpperCase(), operationId: randomUUID(), payloadHash: "a".repeat(64) } });
  await fixture.admin.enrollmentPayment.update({ where: { id: payment.id }, data: {
    status: "CONFIRMED", version: 2, decisionOperationId: randomUUID(), decisionHash: "b".repeat(64),
    decidedBy: fixture.actor.id, decidedAt: new Date(),
  } });
  const enrollment = await fixture.admin.studentEnrollment.create({ data: { userId, applicationId: seed.application.id, paymentId: payment.id } });
  return { enrollmentId: enrollment.id, userId, paymentId: payment.id };
}

// T007 has not expanded owned cleanup yet: every new-table test deliberately
// rolls back, including successful assertions and deferred constraint evaluation.
async function rollback(run: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  const done = new Error("Intentional owned module transaction rollback.");
  try {
    await fixture.admin.$transaction(async tx => {
      await run(tx);
      await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
      throw done;
    });
  } catch (error) { if (error !== done) throw error; }
}

async function initial(tx: Prisma.TransactionClient, source: PaidSource, module = 1) {
  const id = randomUUID();
  await tx.$executeRaw`INSERT INTO public.module_progress(id,"enrollmentId","userId",module)
    VALUES(${id}::uuid,${source.enrollmentId}::uuid,${source.userId}::uuid,${module})`;
  return id;
}

async function transition(tx: Prisma.TransactionClient, source: PaidSource, progressId: string,
  options: { module?: number; version?: number; note?: string; actorId?: string; operationActorId?: string; paymentId?: string } = {}) {
  const module = options.module ?? 1; const version = options.version ?? 2;
  const reverse = version % 2 === 1;
  const action = reverse ? "REVERSE" : "COMPLETE";
  const oldState = reverse ? "COMPLETED" : "IN_PROGRESS";
  const newState = reverse ? "IN_PROGRESS" : "COMPLETED";
  const operationId = randomUUID(); const revisionId = randomUUID(); const saved = new Date();
  const actorId = options.actorId ?? fixture.actor.id;
  const operationActorId = options.operationActorId ?? actorId;
  await tx.$executeRaw`INSERT INTO public.module_progress_operations
    ("operationId","actorId","enrollmentId","userId",module,action,"expectedVersion","requestHash",receipt)
    VALUES(${operationId}::uuid,${operationActorId}::uuid,${source.enrollmentId}::uuid,${source.userId}::uuid,${module},${action},${version - 1},${"c".repeat(64)},'{}'::jsonb)`;
  await tx.$executeRaw`UPDATE public.module_progress SET state=${newState},version=${version},
    "latestRevisionId"=${revisionId}::uuid,"updatedAt"=${saved}::timestamptz,
    "completedAt"=${reverse ? null : saved}::timestamptz WHERE id=${progressId}::uuid`;
  await tx.$executeRaw`INSERT INTO public.module_progress_revisions
    (id,"progressId","enrollmentId","userId",module,version,"oldState","newState","sourcePaymentId","actorId","operationId",action,"expectedVersion",note,"dependencySnapshot","createdAt")
    VALUES(${revisionId}::uuid,${progressId}::uuid,${source.enrollmentId}::uuid,${source.userId}::uuid,${module},${version},${oldState},${newState},
      ${options.paymentId ?? source.paymentId}::uuid,${actorId}::uuid,${operationId}::uuid,${action},${version - 1},${options.note ?? "Synthetic academy assessment."},'{}'::jsonb,${saved}::timestamptz)`;
  return { operationId, revisionId };
}

describe("closed assessed module progress foundation", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterAll(() => fixture.close());

  it("enables RLS and denies all direct runtime/platform access to progress and private history", async () => {
    const rows = await fixture.runtime.$queryRaw<Array<{ name: string; rls: boolean; accessible: boolean; exposed: boolean }>>`
      SELECT c.relname AS name,c.relrowsecurity AS rls,
        has_table_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS accessible,
        (EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee=0)
         OR EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role')
           AND has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))) AS exposed
      FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY(${tables}::text[])`;
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toEqual({ name: row.name, rls: true, accessible: false, exposed: false });
    await expect(fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`SELECT * FROM public.module_progress_revisions`)).rejects.toThrow();
  });

  it("keeps a non-login private owner and only column-scoped projection updates", async () => {
    const roles = await fixture.runtime.$queryRaw<Array<{ safe: boolean }>>`
      SELECT NOT (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
       AND NOT pg_has_role(current_user,r.oid,'MEMBER') AND NOT pg_has_role('oak_runtime',r.oid,'MEMBER')
       AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid)
       AND NOT has_schema_privilege(r.oid,'public','CREATE') AS safe FROM pg_roles r WHERE rolname='oak_enrollment_owner'`;
    expect(roles).toEqual([{ safe: true }]);
    const grants = await fixture.admin.$queryRaw<Array<{ projection: boolean; identity: boolean; history: boolean; operation: boolean; deletion: boolean }>>`
      SELECT has_column_privilege('oak_enrollment_owner','public.module_progress','version','UPDATE') AS projection,
       has_column_privilege('oak_enrollment_owner','public.module_progress','userId','UPDATE') AS identity,
       has_table_privilege('oak_enrollment_owner','public.module_progress_revisions','UPDATE') AS history,
       has_table_privilege('oak_enrollment_owner','public.module_progress_operations','UPDATE') AS operation,
       has_table_privilege('oak_enrollment_owner','public.module_progress','DELETE,TRUNCATE') AS deletion`;
    expect(grants).toEqual([{ projection: true, identity: false, history: false, operation: false, deletion: false }]);
    const guards = await fixture.runtime.$queryRaw<Array<{ name: string; fixed: boolean; definer: boolean; exposed: boolean }>>`
      SELECT p.proname AS name,coalesce('search_path=pg_catalog, pg_temp'=ANY(p.proconfig),false) AS fixed,p.prosecdef AS definer,
        (has_function_privilege(current_user,p.oid,'EXECUTE') OR EXISTS(SELECT 1 FROM pg_roles r
          WHERE r.rolname IN('anon','authenticated','service_role') AND has_function_privilege(r.oid,p.oid,'EXECUTE'))) AS exposed
      FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname IN
        ('oak_guard_module_history','oak_guard_module_progress','oak_guard_module_revision','oak_check_module_sequence','oak_check_module_operation')`;
    expect(guards).toHaveLength(5);
    for (const row of guards) expect(row).toEqual({ name: row.name, fixed: true, definer: ["oak_check_module_sequence", "oak_check_module_operation"].includes(row.name), exposed: false });
  });

  it("starts uncompleted at version 1 and forbids duplicate/deferred modules", async () => {
    const source = await paidSource();
    await rollback(async tx => {
      await tx.$executeRaw`SET LOCAL ROLE oak_enrollment_owner`;
      const id = await initial(tx, source);
      expect(await tx.$queryRaw`SELECT state,version,"completedAt","latestRevisionId" FROM public.module_progress WHERE id=${id}::uuid`)
        .toEqual([{ state: "IN_PROGRESS", version: 1, completedAt: null, latestRevisionId: null }]);
    });
    await expect(rollback(async tx => { await initial(tx, source); await initial(tx, source); })).rejects.toThrow();
    await expect(rollback(async tx => { await initial(tx, source, 3); })).rejects.toThrow();
  });

  it("refuses cross-owner and Experienced progress sources", async () => {
    const alice = await paidSource(); const bob = await paidSource(true);
    await expect(rollback(async tx => { await initial(tx, { ...alice, userId: bob.userId }); })).rejects.toThrow();
    await expect(rollback(async tx => { await initial(tx, bob); })).rejects.toThrow();
  });

  it("requires exact projection/revision/operation agreement and preserves a completion/reversal chain", async () => {
    const source = await paidSource();
    await rollback(async tx => {
      await tx.$executeRaw`SET LOCAL ROLE oak_enrollment_owner`;
      const id = await initial(tx, source);
      await transition(tx, source, id);
      await transition(tx, source, id, { version: 3, note: "Synthetic assessment correction." });
      expect(await tx.$queryRaw`SELECT version,state,"completedAt" FROM public.module_progress WHERE id=${id}::uuid`)
        .toEqual([{ version: 3, state: "IN_PROGRESS", completedAt: null }]);
      const revisions = await tx.$queryRaw<Array<{ version: number }>>`SELECT version FROM public.module_progress_revisions WHERE "progressId"=${id}::uuid ORDER BY version`;
      expect(revisions.map(row => row.version)).toEqual([2, 3]);
    });
    expect(await fixture.admin.$queryRaw`SELECT count(*)::integer AS count FROM public.module_progress`).toEqual([{ count: 0 }]);
  });

  it("rejects fabricated projection without a matching immutable event at the deferred boundary", async () => {
    const source = await paidSource();
    await expect(rollback(async tx => {
      const id = await initial(tx, source);
      await tx.$executeRaw`UPDATE public.module_progress SET state='COMPLETED',version=2,"completedAt"="updatedAt","latestRevisionId"=${randomUUID()}::uuid WHERE id=${id}::uuid`;
    })).rejects.toThrow();
  });

  it("rejects blank notes, Student assessment actors, foreign paid sources and cross-actor operations", async () => {
    const source = await paidSource(); const foreign = await paidSource(true);
    for (const options of [{ note: " " }, { actorId: fixture.alice.id }, { paymentId: foreign.paymentId }, { operationActorId: fixture.alice.id }]) {
      await expect(rollback(async tx => { const id = await initial(tx, source); await transition(tx, source, id, options); })).rejects.toThrow();
    }
  });

  it("never treats a paid Module 1 as a paid Module 2 source", async () => {
    const source = await paidSource();
    await expect(rollback(async tx => { const id = await initial(tx, source, 2); await transition(tx, source, id, { module: 2 }); })).rejects.toThrow();
  });

  it("rejects operation-only receipts and editing immutable operations/revisions", async () => {
    const source = await paidSource();
    await expect(rollback(async tx => {
      await tx.$executeRaw`INSERT INTO public.module_progress_operations("operationId","actorId","enrollmentId","userId",module,action,"expectedVersion","requestHash",receipt)
        VALUES(${randomUUID()}::uuid,${fixture.actor.id}::uuid,${source.enrollmentId}::uuid,${source.userId}::uuid,1,'COMPLETE',1,${"d".repeat(64)},'{}'::jsonb)`;
    })).rejects.toThrow();
    for (const target of ["operation", "revision"] as const) {
      await expect(rollback(async tx => {
        const id = await initial(tx, source); const receipt = await transition(tx, source, id);
        if (target === "operation") await tx.$executeRaw`UPDATE public.module_progress_operations SET receipt='{}'::jsonb WHERE "operationId"=${receipt.operationId}::uuid`;
        else await tx.$executeRaw`UPDATE public.module_progress_revisions SET note='Overwrite' WHERE id=${receipt.revisionId}::uuid`;
      })).rejects.toThrow();
    }
  });
});
