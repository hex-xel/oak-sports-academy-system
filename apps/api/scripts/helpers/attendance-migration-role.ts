import type { PrismaClient } from "@prisma/client";

/**
 * Prepare only the reviewed managed-development migration login's SET ROLE authority.
 * @param admin Owner-invoked guarded postgres client, after target/history verification.
 * @returns Nothing when the private attendance role is safe and postgres can create its functions.
 * @throws Static SQL refusal for wrong identity or unsafe role/membership.
 * @remarks Mirrors scheduling preparation after prior managed SQLSTATE42501 ownership failures;
 * runtime gains no membership and postgres gains no inherited attendance privilege on PG16+.
 */
export async function prepareAttendanceMigrationRole(admin: PrismaClient): Promise<void> {
  await admin.$executeRaw`DO $prepare$
  BEGIN
    IF current_user<>'postgres' OR current_database()<>'postgres' THEN RAISE EXCEPTION 'Migration identity required'; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_attendance_owner') THEN
      CREATE ROLE oak_attendance_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_attendance_owner' AND
      (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) OR
      EXISTS(SELECT 1 FROM pg_auth_members WHERE member='oak_attendance_owner'::regrole) OR
      pg_has_role('oak_runtime','oak_attendance_owner','MEMBER') OR pg_has_role('oak_api','oak_attendance_owner','MEMBER') THEN
      RAISE EXCEPTION 'Unsafe attendance function owner';
    END IF;
    IF current_setting('server_version_num')::integer>=160000 THEN
      EXECUTE 'GRANT oak_attendance_owner TO postgres WITH INHERIT FALSE';
      EXECUTE 'GRANT oak_attendance_owner TO postgres WITH SET TRUE';
      IF NOT pg_has_role('postgres','oak_attendance_owner','SET') THEN RAISE EXCEPTION 'Owner transfer unavailable'; END IF;
    ELSE
      GRANT oak_attendance_owner TO postgres;
    END IF;
  END $prepare$`;
}
