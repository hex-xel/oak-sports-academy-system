import type { PrismaClient } from "@prisma/client";

/** Verify deployed Elite catalog, checkout and scheduling boundaries without reading accounts or changing configuration.
 * @param client Existing guarded database client.
 * @returns Nothing when validated product constraints and internal function ACLs retain the private table boundary.
 * @throws Static error on missing/unvalidated constraints or direct runtime writes.
 */
export async function checkEliteFoundationSecurity(client: PrismaClient): Promise<void> {
  const rows=await client.$queryRaw<Array<{safe:boolean}>>`
    SELECT (SELECT count(*)=2 AND bool_and(convalidated) FROM pg_constraint
      WHERE conrelid='public.training_offers'::regclass AND conname IN('offer_group_purpose','training_offer_duration_by_kind'))
      AND NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.training_offers'::regclass AND conname='elite_offer_rollout_closed')
      AND c.relrowsecurity AND NOT pg_has_role('oak_runtime',c.relowner,'MEMBER')
      AND NOT has_table_privilege('oak_runtime',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS safe
    FROM pg_class c WHERE c.oid='public.training_offers'::regclass`;
  if(rows.length!==1 || rows[0]?.safe!==true) throw new Error("Elite catalog foundation security checkpoint failed.");
  const checkout=await client.$queryRaw<Array<{safe:boolean}>>`SELECT convalidated AS safe FROM pg_constraint
    WHERE conrelid='public.enrollment_checkouts'::regclass AND conname='checkout_duration_by_kind'`;
  if(checkout.length!==1 || checkout[0]?.safe!==true) throw new Error("Elite checkout foundation security checkpoint failed.");
  const scheduling=await client.$queryRaw<Array<{safe:boolean}>>`SELECT
    (SELECT count(*)=1 AND bool_and(convalidated) FROM pg_constraint
      WHERE conrelid='public.group_training_sessions'::regclass AND conname='scheduling_class_capacity')
    AND NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.group_training_sessions'::regclass AND conname='elite_schedule_rollout_closed') AS safe`;
  if(scheduling[0]?.safe!==true) throw new Error("Elite scheduling foundation security checkpoint failed.");
  const draft=await client.$queryRaw<Array<{safe:boolean}>>`SELECT
    p.proowner='oak_scheduling_owner'::regrole AND NOT p.prosecdef
    AND NOT has_function_privilege('oak_runtime',p.oid,'EXECUTE')
    AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE a.privilege_type='EXECUTE' AND a.grantee<>p.proowner) AS safe
    FROM pg_proc p WHERE p.oid='public.oak_schedule_elite_draft(uuid,uuid,integer,jsonb)'::regprocedure`;
  if(draft.length!==1 || draft[0]?.safe!==true) throw new Error("Elite draft security checkpoint failed.");
  const publication=await client.$queryRaw<Array<{safe:boolean}>>`SELECT
    p.proowner='oak_scheduling_owner'::regrole AND NOT p.prosecdef
    AND NOT has_function_privilege('oak_runtime',p.oid,'EXECUTE')
    AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE a.privilege_type='EXECUTE' AND a.grantee<>p.proowner) AS safe
    FROM pg_proc p WHERE p.oid='public.oak_schedule_elite_publish(uuid,uuid,integer,boolean)'::regprocedure`;
  if(publication.length!==1 || publication[0]?.safe!==true) throw new Error("Elite publication security checkpoint failed.");
  const changes=await client.$queryRaw<Array<{safe:boolean}>>`SELECT count(*)=3 AND bool_and(
    p.proowner='oak_scheduling_owner'::regrole AND NOT p.prosecdef
    AND NOT has_function_privilege('oak_runtime',p.oid,'EXECUTE')
    AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE a.privilege_type='EXECUTE' AND a.grantee<>p.proowner)) AS safe
    FROM pg_proc p WHERE p.oid IN(
      'public.oak_schedule_elite_snapshot(public.group_training_sessions,uuid,uuid)'::regprocedure,
      'public.oak_schedule_elite_revise(uuid,uuid,integer,jsonb,text,boolean)'::regprocedure,
      'public.oak_schedule_elite_cancel(uuid,uuid,integer,text,boolean)'::regprocedure)`;
  if(changes[0]?.safe!==true) throw new Error("Elite change security checkpoint failed.");
}
