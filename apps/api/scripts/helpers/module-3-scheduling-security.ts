import type { PrismaClient } from "@prisma/client";

/**
 * Verify private T016 tables and the reviewed permission-scoped read/write functions.
 * @param client Existing owner/disposable client. @param runtimeRole Reviewed restricted runtime login.
 * @returns Nothing when tables/functions retain RLS, ownership and execute-only permissions.
 * @throws A static error on privilege drift; does not inspect private data or mutate roles/records.
 */
export async function checkModule3SchedulingSecurity(client: PrismaClient, runtimeRole: "oak_api" | "oak_api_test"): Promise<void> {
  const tables = await client.$queryRaw<Array<{ safe: boolean }>>`
    SELECT c.relrowsecurity AND c.relforcerowsecurity
      AND (c.relname<>'module_3_schedule_events' OR NOT has_table_privilege('oak_scheduling_owner',c.oid,'UPDATE,DELETE,TRUNCATE'))
      AND NOT has_table_privilege(${runtimeRole}::name,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
      AND NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role')
        AND has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))
      AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee=0) AS safe
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
      AND c.relname IN('module_3_sessions','module_3_session_members','module_3_schedule_operations','module_3_schedule_events')`;
  const functions = await client.$queryRaw<Array<{ safe: boolean }>>`
    SELECT p.prosecdef AND 'search_path=pg_catalog, pg_temp'=ANY(p.proconfig)
      AND pg_get_userbyid(p.proowner)=CASE p.proname WHEN 'oak_module_3_schedule_candidates' THEN 'oak_enrollment_owner' WHEN 'oak_module_3_schedule_member' THEN 'oak_enrollment_owner' WHEN 'oak_guard_module_3_overlap' THEN 'oak_registration_owner' WHEN 'oak_guard_module_3_participant_overlap' THEN 'oak_registration_owner' ELSE 'oak_scheduling_owner' END
      AND has_function_privilege(${runtimeRole}::name,p.oid,'EXECUTE')=(p.proname IN('oak_module_3_schedule_candidates','oak_module_3_schedule_write','oak_module_3_schedule_read','oak_module_3_schedule_events'))
      AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
      AND NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role') AND has_function_privilege(r.oid,p.oid,'EXECUTE')) AS safe
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
      AND p.proname IN('oak_module_3_schedule_candidates','oak_module_3_schedule_roster_guard','oak_module_3_schedule_member','oak_module_3_schedule_write','oak_guard_module_3_overlap','oak_guard_module_3_participant_overlap','oak_module_3_schedule_read','oak_module_3_schedule_events')`;
  if (tables.length !== 4 || functions.length !== 8 || [...tables, ...functions].some(row => !row.safe)) {
    throw new Error("Module 3 scheduling foundation security checkpoint failed.");
  }
}
