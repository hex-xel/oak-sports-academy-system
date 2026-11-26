import type { PrismaClient } from "@prisma/client";

/** Fixed child-first inventory; runtime callers cannot choose SQL identifiers. */
export const ATTENDANCE_TABLES = ["medical_credit_revisions", "medical_carry_credits", "absence_decisions",
  "absence_requests", "absence_evidence", "absence_operations", "package_session_entries", "attendance_revisions",
  "attendance_operations", "attendance_records"] as const;
/** Reviewed attendance/medical table name for explicit fixture ownership. */
export type AttendanceTable = typeof ATTENDANCE_TABLES[number];

/**
 * Inspect closed tables and authorized Admin accounting/read functions without reading medical data or changing records.
 * @param client Existing trusted checkpoint or disposable fixture client.
 * @param runtimeRole Fixed restricted application login to inspect.
 * @returns Nothing when all reviewed RLS/grant/guard boundaries match.
 * @throws Static safe error on missing or unsafe metadata. Performs read-only catalog queries.
 */
export async function checkAttendanceFoundationSecurity(client: PrismaClient, runtimeRole: "oak_api" | "oak_api_test"): Promise<void> {
  const tables = await client.$queryRaw<Array<{ safe: boolean }>>`
    SELECT c.relrowsecurity AND c.relowner<>'oak_attendance_owner'::regrole
     AND NOT has_table_privilege(${runtimeRole}::name,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     AND NOT has_any_column_privilege(${runtimeRole}::name,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
     AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee=0)
     AND NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role') AND
      (has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
     AND has_table_privilege('oak_attendance_owner',c.oid,'SELECT')
     AND has_table_privilege('oak_attendance_owner',c.oid,'INSERT')
     AND NOT has_table_privilege('oak_attendance_owner',c.oid,'DELETE,TRUNCATE') AS safe
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY(${[...ATTENDANCE_TABLES]}::text[])`;
  const owners = await client.$queryRaw<Array<{ safe: boolean }>>`
    SELECT NOT (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
     AND NOT pg_has_role(${runtimeRole}::name,oid,'MEMBER') AND NOT pg_has_role('oak_runtime',oid,'MEMBER')
     AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid)
     AND NOT has_schema_privilege(oid,'public','CREATE')
     AND has_column_privilege(oid,'public.package_entitlements','usedSessions','UPDATE')
     AND NOT has_column_privilege(oid,'public.package_entitlements','totalSessions','UPDATE')
     AND NOT has_column_privilege(oid,'public.package_entitlements','endsAt','UPDATE') AS safe
    FROM pg_roles WHERE rolname='oak_attendance_owner'`;
  const guards = await client.$queryRaw<Array<{ safe: boolean }>>`
    SELECT NOT p.prosecdef AND coalesce('search_path=pg_catalog, pg_temp'=ANY(p.proconfig),false)
     AND NOT has_function_privilege(${runtimeRole}::name,p.oid,'EXECUTE')
     AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
     AND NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role') AND has_function_privilege(r.oid,p.oid,'EXECUTE')) AS safe
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND
     p.proname IN('oak_guard_attendance_history','oak_guard_attendance_usage','oak_guard_attendance_entry','oak_guard_absence_projection')`;
  const functions = await client.$queryRaw<Array<{ safe: boolean }>>`
    SELECT pg_get_userbyid(p.proowner)='oak_attendance_owner' AND
     coalesce('search_path=pg_catalog, pg_temp'=ANY(p.proconfig),false)
     AND p.prosecdef=(p.proname NOT IN('oak_attendance_audit','oak_attendance_session_summary','oak_attendance_own_rows','oak_attendance_request_projection','oak_absence_admin_summary'))
     AND CASE WHEN p.proname IN('oak_attendance_mark','oak_attendance_session') THEN
       position('s."startsAt">checked' IN p.prosrc)>0 AND position('s."endsAt">checked' IN p.prosrc)=0
       WHEN p.proname='oak_attendance_session_summary' THEN
       position('s."startsAt"<=p_now' IN p.prosrc)>0 AND position('s."endsAt"<=p_now' IN p.prosrc)=0
       ELSE true END
     AND has_function_privilege(${runtimeRole}::name,p.oid,'EXECUTE')=(p.proname NOT IN('oak_attendance_audit','oak_attendance_session_summary','oak_attendance_own_rows','oak_attendance_request_projection','oak_absence_admin_summary'))
     AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
     AND NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role') AND has_function_privilege(r.oid,p.oid,'EXECUTE')) AS safe
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND
     p.proname IN('oak_attendance_audit','oak_attendance_mark','oak_attendance_operation','oak_attendance_session_summary','oak_attendance_sessions','oak_attendance_session','oak_attendance_own_rows','oak_attendance_request_projection','oak_attendance_student_history','oak_attendance_student_summary','oak_attendance_student_request','oak_absence_evidence_stage','oak_absence_evidence_view','oak_absence_submit','oak_absence_submit_operation','oak_absence_admin_summary','oak_absence_admin_queue','oak_absence_admin_detail','oak_absence_decide','oak_absence_decision_operation','oak_attendance_student_notifications')`;
  const receiptConstraint = await client.$queryRaw<Array<{ safe: boolean }>>`
    SELECT convalidated AND condeferrable AND condeferred AS safe FROM pg_constraint
    WHERE conrelid='public.attendance_revisions'::regclass AND conname='attendance_revision_operation_actor'`;
  if (tables.length !== ATTENDANCE_TABLES.length || owners.length !== 1 || guards.length !== 4 || functions.length !== 21 || receiptConstraint.length !== 1 ||
    [...tables, ...owners, ...guards, ...functions, ...receiptConstraint].some(row => !row.safe)) throw new Error("Attendance foundation security checkpoint failed.");
}
