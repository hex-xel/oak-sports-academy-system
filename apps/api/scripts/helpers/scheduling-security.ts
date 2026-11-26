import type { PrismaClient } from "@prisma/client";

/** Fixed scheduling foundation tables; never derived from requests or environment input. */
export const SCHEDULING_TABLES = ["scheduling_age_bands", "scheduling_coaches", "training_areas", "scheduling_availability",
  "group_training_sessions", "session_assignments", "schedule_revisions", "scheduling_operations", "schedule_recipient_events"] as const;
/** Synthetic fixture ownership kind, restricted to the reviewed table inventory. */
export type SchedulingTable = typeof SCHEDULING_TABLES[number];

/**
 * Inspect the complete foundation privilege envelope without changing records or roles.
 * @param client Trusted owner/test checkpoint client; no provider or environment loading.
 * @param runtimeRole Reviewed restricted login, never a request-selected principal.
 * @returns Nothing when nine tables/sixteen reviewed functions and their owners match the boundary.
 * @throws Static safe error on missing objects, unsafe effective privileges or role drift.
 * @remarks Read-only metadata checks; row-level behavior is verified by separate restricted tests.
 */
export async function checkSchedulingFoundationSecurity(client: PrismaClient, runtimeRole: "oak_api" | "oak_api_test"): Promise<void> {
  const tables = await client.$queryRaw<Array<{ name: string; safe: boolean }>>`
    SELECT c.relname AS name,c.relrowsecurity AND pg_get_userbyid(c.relowner)='postgres'
      AND EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid=c.oid AND t.tgname='scheduling_record_guard'
        AND NOT t.tgisinternal AND t.tgenabled='O' AND t.tgfoid='public.oak_guard_scheduling_records()'::regprocedure)
      AND has_table_privilege(${runtimeRole}::name,c.oid,'SELECT')
      AND NOT has_table_privilege(${runtimeRole}::name,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT pg_has_role(${runtimeRole}::name,c.relowner,'MEMBER')
      AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee=0)
      AND NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role')
        AND has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS safe
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=ANY(${[...SCHEDULING_TABLES]}::text[])`;
  const owner = await client.$queryRaw<Array<{ safe: boolean }>>`
    SELECT NOT (r.rolcanlogin OR r.rolinherit OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
      AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)
      AND NOT pg_has_role(${runtimeRole}::name,r.oid,'MEMBER') AND NOT pg_has_role('oak_runtime',r.oid,'MEMBER')
      AND NOT has_schema_privilege(r.oid,'public','CREATE') AS safe
    FROM pg_roles r WHERE r.rolname='oak_scheduling_owner'`;
  const functions = await client.$queryRaw<Array<{ safe: boolean }>>`
    SELECT coalesce('search_path=pg_catalog, pg_temp'=ANY(p.proconfig),false)
      AND (p.proname<>'oak_schedule_recommendation_inputs' OR p.provolatile='s')
      AND p.prosecdef=(p.proname IN('oak_schedule_session_visible','oak_schedule_configure','oak_schedule_draft','oak_schedule_eligible','oak_schedule_initialize_bands','oak_schedule_publish','oak_schedule_revise','oak_schedule_cancel','oak_schedule_recommendation_inputs'))
      AND pg_get_userbyid(p.proowner)=CASE WHEN p.proname='oak_guard_scheduling_records' THEN 'postgres' ELSE 'oak_scheduling_owner' END
      AND has_function_privilege(${runtimeRole}::name,p.oid,'EXECUTE')=(p.proname IN('oak_schedule_session_visible','oak_schedule_configure','oak_schedule_draft','oak_schedule_eligible','oak_schedule_initialize_bands','oak_schedule_publish','oak_schedule_revise','oak_schedule_cancel','oak_schedule_recommendation_inputs'))
      AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
      AND NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role')
        AND has_function_privilege(r.oid,p.oid,'EXECUTE')) AS safe
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
      AND p.proname IN('oak_schedule_session_visible','oak_guard_scheduling_records','oak_schedule_audit','oak_schedule_configure',
        'oak_schedule_candidate','oak_schedule_draft_audit','oak_schedule_draft','oak_schedule_eligible','oak_schedule_initialize_bands','oak_schedule_publish','oak_schedule_publish_audit','oak_schedule_revise','oak_schedule_cancel','oak_schedule_change_audit','oak_schedule_snapshot','oak_schedule_recommendation_inputs')`;
  const intervals = await client.$queryRaw<Array<{ safe: boolean }>>`SELECT convalidated AS safe FROM pg_constraint
    WHERE conrelid='public.group_training_sessions'::regclass AND conname='scheduling_session_interval' AND contype='c'`;
  if (intervals.length !== 1 || !intervals[0]?.safe || tables.length !== SCHEDULING_TABLES.length || tables.some(row => !row.safe) || owner.length !== 1 || !owner[0]?.safe ||
    functions.length !== 16 || functions.some(row => !row.safe)) throw new Error("Scheduling foundation security checkpoint failed.");
}
