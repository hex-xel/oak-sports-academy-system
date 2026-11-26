import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";

const fixture = createSecurityDatabase();

describe("non-superuser migration function ownership and grant boundary", () => {
  beforeAll(() => fixture.connect());
  afterAll(() => fixture.close());

  it.each([false, true])("requires inherited owner privileges after SET-capable transfer (inherit=%s)", async inherit => {
    const suffix = randomUUID().replaceAll("-", "");
    // Identifiers are test-generated ASCII only, never input or connection data.
    const role = `oak_probe_${suffix}`;
    const schema = `oak_probe_${suffix}`;
    const roleSql = Prisma.raw(`"${role}"`);
    const schemaSql = Prisma.raw(`"${schema}"`);
    const fnSql = Prisma.raw(`"${schema}".owner_probe()`);
    const rollback = new Error("Synthetic ownership probe rollback");
    await expect(fixture.admin.$transaction(async tx => {
      // All temporary role/schema/membership/function changes roll back, including
      // successful probes. No persistent test login or runtime membership is created.
      await tx.$executeRaw(Prisma.sql`CREATE ROLE ${roleSql} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
        ${Prisma.raw(inherit ? "INHERIT" : "NOINHERIT")}`);
      await tx.$executeRaw(Prisma.sql`CREATE SCHEMA ${schemaSql}`);
      await tx.$executeRaw(Prisma.sql`GRANT USAGE,CREATE ON SCHEMA ${schemaSql} TO ${roleSql},oak_enrollment_owner`);
      // A new membership defaults SET TRUE; inheritance follows this probe's role
      // attribute on both older PG and PG16+'s per-membership defaults.
      await tx.$executeRaw(Prisma.sql`GRANT oak_enrollment_owner TO ${roleSql}`);
      await tx.$executeRaw(Prisma.sql`SET LOCAL ROLE ${roleSql}`);
      const identities = await tx.$queryRaw<Array<{ role: string; superuser: boolean }>>`
        SELECT current_user AS role,rolsuper AS superuser FROM pg_roles WHERE rolname=current_user`;
      expect(identities).toEqual([{ role, superuser: false }]);
      await tx.$executeRaw(Prisma.sql`CREATE FUNCTION ${fnSql} RETURNS integer LANGUAGE sql AS 'SELECT 1'`);
      await tx.$executeRaw(Prisma.sql`REVOKE ALL ON FUNCTION ${fnSql} FROM PUBLIC`);
      await tx.$executeRaw(Prisma.sql`ALTER FUNCTION ${fnSql} OWNER TO oak_enrollment_owner`);
      const grant = () => tx.$executeRaw(Prisma.sql`GRANT EXECUTE ON FUNCTION ${fnSql} TO oak_runtime`);
      if (!inherit) {
        await expect(grant()).rejects.toThrow();
      } else {
        await grant();
        const results = await tx.$queryRaw<Array<{ executable: boolean; runtime_owner: boolean }>>`
          SELECT has_function_privilege('oak_runtime',${schema + ".owner_probe()"},'EXECUTE') AS executable,
            pg_has_role('oak_runtime','oak_enrollment_owner','MEMBER') AS runtime_owner`;
        expect(results).toEqual([{ executable: true, runtime_owner: false }]);
      }
      throw rollback;
    })).rejects.toBe(rollback);
    expect(await fixture.admin.$queryRaw<Array<{ count: bigint }>>`
      SELECT count(*) AS count FROM pg_roles WHERE rolname=${role}`).toEqual([{ count: 0n }]);
  });
});
