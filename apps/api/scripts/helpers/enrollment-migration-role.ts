import type { PrismaClient } from "@prisma/client";

/**
 * Prepare the trusted postgres migration login to transfer functions to their non-login owner.
 * @param admin Privileged client after the caller's confirmed development-target/identity checks.
 * @returns Nothing; creates the baseline role if absent and grants migration-only SET/inherited owner access.
 * @throws Database/static authorization errors; caller reports only a safe checkpoint stage.
 * @remarks Owner-run deployment setup only, never imported by runtime. Source: PostgreSQL
 * ALTER FUNCTION ownership requires SET ROLE; observed Supabase SQLSTATE42501
 * 'must be able to SET ROLE "oak_enrollment_owner"'. SET permits ALTER OWNER;
 * INHERIT also permits the migration's GRANT EXECUTE after that transfer. Both
 * apply only to trusted postgres; ADMIN is not broadened. The owner itself remains
 * NOLOGIN/NOINHERIT. Runtime/platform roles gain no membership.
 * https://www.postgresql.org/docs/17/sql-alterfunction.html
 * https://www.postgresql.org/docs/17/sql-grant.html
 */
export async function prepareEnrollmentMigrationRole(admin: PrismaClient): Promise<void> {
  await admin.$executeRaw`DO $setup$
  BEGIN
    IF current_user<>'postgres' OR current_database()<>'postgres' THEN
      RAISE EXCEPTION 'Migration identity required';
    END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_enrollment_owner') THEN
      CREATE ROLE oak_enrollment_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_enrollment_owner' AND
      (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
      OR EXISTS(SELECT 1 FROM pg_auth_members WHERE member='oak_enrollment_owner'::regrole)
      OR pg_has_role('oak_runtime','oak_enrollment_owner','MEMBER')
      OR pg_has_role('oak_api','oak_enrollment_owner','MEMBER') THEN
      RAISE EXCEPTION 'Unsafe enrollment function owner';
    END IF;
    IF current_setting('server_version_num')::integer>=160000 THEN
      EXECUTE 'GRANT oak_enrollment_owner TO postgres WITH INHERIT TRUE';
      EXECUTE 'GRANT oak_enrollment_owner TO postgres WITH SET TRUE';
      IF NOT pg_has_role('postgres','oak_enrollment_owner','SET') OR
         NOT pg_has_role('postgres','oak_enrollment_owner','USAGE') THEN
        RAISE EXCEPTION 'Owner transfer and grant privileges unavailable';
      END IF;
    ELSE
      GRANT oak_enrollment_owner TO postgres;
      IF NOT pg_has_role('postgres','oak_enrollment_owner','MEMBER') OR
         NOT pg_has_role('postgres','oak_enrollment_owner','USAGE') THEN
        RAISE EXCEPTION 'Owner transfer and grant privileges unavailable';
      END IF;
    END IF;
  END $setup$`;
}
