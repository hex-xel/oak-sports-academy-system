import type { PrismaClient } from "@prisma/client";

/**
 * Prepare only the trusted development migration login for fixed function-owner transfer.
 * @param admin Privileged client after the caller verified its development target and postgres identity.
 * @returns Nothing; validates the nonlogin owner and grants the migration login SET/inherited owner access, never runtime access.
 * @throws Static/database error reported by the guarded caller without raw diagnostics.
 * @remarks Owner-run setup only. Module 3 creates triggers after RESET ROLE; PostgreSQL
 * checks EXECUTE on the private trigger function at CREATE TRIGGER. Supabase reported
 * SQLSTATE42501 for oak_module_3_schedule_roster_guard on 2026-11-21 with INHERIT FALSE.
 * See https://www.postgresql.org/docs/17/sql-createtrigger.html . Never imported by the API.
 */
export async function prepareSchedulingMigrationRole(admin: PrismaClient): Promise<void> {
  await admin.$executeRaw`DO $prepare$
  BEGIN
    IF current_user<>'postgres' OR current_database()<>'postgres' THEN RAISE EXCEPTION 'Migration identity required'; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_scheduling_owner') THEN
      CREATE ROLE oak_scheduling_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_scheduling_owner' AND
      (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) OR
      EXISTS(SELECT 1 FROM pg_auth_members WHERE member='oak_scheduling_owner'::regrole) OR
      pg_has_role('oak_runtime','oak_scheduling_owner','MEMBER') OR pg_has_role('oak_api','oak_scheduling_owner','MEMBER') THEN
      RAISE EXCEPTION 'Unsafe scheduling function owner';
    END IF;
    IF current_setting('server_version_num')::integer>=160000 THEN
      EXECUTE 'GRANT oak_scheduling_owner TO postgres WITH INHERIT TRUE';
      EXECUTE 'GRANT oak_scheduling_owner TO postgres WITH SET TRUE';
      IF NOT pg_has_role('postgres','oak_scheduling_owner','SET') OR NOT pg_has_role('postgres','oak_scheduling_owner','USAGE') THEN
        RAISE EXCEPTION 'Migration owner privileges unavailable'; END IF;
    ELSE
      GRANT oak_scheduling_owner TO postgres;
    END IF;
  END $prepare$`;
}
