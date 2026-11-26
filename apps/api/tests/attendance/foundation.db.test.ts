import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";

const fixture = createSecurityDatabase();
const tables = ["attendance_records", "attendance_operations", "attendance_revisions", "package_session_entries"];

describe("closed attendance accounting foundation", () => {
  beforeAll(() => fixture.connect());
  afterAll(() => fixture.close());

  it("enables RLS and exposes no direct runtime access or private-owner membership", async () => {
    const rows = await fixture.runtime.$queryRaw<Array<{ name: string; rls: boolean; accessible: boolean }>>`
      SELECT c.relname AS name,c.relrowsecurity AS rls,
       (has_table_privilege(current_user,c.oid,'SELECT') OR has_table_privilege(current_user,c.oid,'INSERT') OR
        has_table_privilege(current_user,c.oid,'UPDATE') OR has_table_privilege(current_user,c.oid,'DELETE') OR
        has_table_privilege(current_user,c.oid,'TRUNCATE')) AS accessible
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=ANY(${tables}::text[])`;
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row).toEqual({ name: row.name, rls: true, accessible: false });
    const roles = await fixture.runtime.$queryRaw<Array<{ safe: boolean }>>`
      SELECT NOT (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
       AND NOT pg_has_role(current_user,oid,'MEMBER') AND NOT pg_has_role('oak_runtime',oid,'MEMBER') AS safe
      FROM pg_roles WHERE rolname='oak_attendance_owner'`;
    expect(roles).toEqual([{ safe: true }]);
  });

  it("permits only private projection updates and keeps fixed-path guards non-callable", async () => {
    const permissions = await fixture.admin.$queryRaw<Array<{ projection: boolean; paid: boolean; journalUpdate: boolean; journalDelete: boolean }>>`
      SELECT has_column_privilege('oak_attendance_owner','public.package_entitlements','usedSessions','UPDATE') AS projection,
       has_column_privilege('oak_attendance_owner','public.package_entitlements','totalSessions','UPDATE') AS paid,
       has_table_privilege('oak_attendance_owner','public.package_session_entries','UPDATE') AS "journalUpdate",
       has_table_privilege('oak_attendance_owner','public.package_session_entries','DELETE') AS "journalDelete"`;
    expect(permissions).toEqual([{ projection: true, paid: false, journalUpdate: false, journalDelete: false }]);
    const guards = await fixture.runtime.$queryRaw<Array<{ fixed: boolean; invoker: boolean; executable: boolean }>>`
      SELECT 'search_path=pg_catalog, pg_temp'=ANY(p.proconfig) AS fixed,NOT p.prosecdef AS invoker,
       has_function_privilege(current_user,p.oid,'EXECUTE') AS executable FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND
       p.proname IN('oak_guard_attendance_history','oak_guard_attendance_usage','oak_guard_attendance_entry')`;
    expect(guards).toHaveLength(3);
    for (const row of guards) expect(row).toEqual({ fixed: true, invoker: true, executable: false });
  });

  it("retains composite source ownership and replaces the zero-only constraint with bounds", async () => {
    const constraints = await fixture.admin.$queryRaw<Array<{ name: string; definition: string }>>`
      SELECT conname AS name,pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE connamespace='public'::regnamespace AND conname IN
       ('attendance_record_source','attendance_revision_source','attendance_entry_revision_source','package_usage_bounds')`;
    expect(constraints).toHaveLength(4);
    expect(constraints.find(row => row.name === "attendance_record_source")?.definition).toContain('"entitlementId"');
    expect(constraints.find(row => row.name === "attendance_entry_revision_source")?.definition).toContain('"resultingDebit"');
    expect(constraints.find(row => row.name === "package_usage_bounds")?.definition).toContain('"totalSessions"');
    await expect(fixture.runtime.$executeRaw`UPDATE public.package_entitlements SET "usedSessions"=1`).rejects.toThrow();
    await expect(fixture.runtime.$executeRaw`DELETE FROM public.package_session_entries`).rejects.toThrow();
  });
});
