import type {PrismaClient} from "@prisma/client";

/**
 * Check immutable initial-belt ownership/uniqueness and private grants using catalogs only.
 * @param client Existing guarded checkpoint client; no environment/connection is created.
 * @returns Nothing when the award table is isolated and its source constraints are valid.
 * @throws A static error on missing/drifted boundaries; does not read Student records or repair data.
 */
export async function checkInitialBeltSecurity(client:PrismaClient):Promise<void>{
  const [row]=await client.$queryRaw<Array<{safe:boolean}>>`SELECT c.relrowsecurity
    AND NOT has_table_privilege('oak_runtime',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    AND NOT has_any_column_privilege('oak_runtime',c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
    AND NOT pg_has_role('oak_runtime','oak_enrollment_owner','MEMBER')
    AND has_table_privilege('oak_enrollment_owner',c.oid,'SELECT') AND has_table_privilege('oak_enrollment_owner',c.oid,'INSERT')
    AND NOT has_table_privilege('oak_enrollment_owner',c.oid,'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    AND NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role')
      AND (has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
    AND (SELECT count(*)=2 AND bool_and(convalidated) FROM pg_constraint WHERE conrelid=c.oid
      AND conname IN('white_belt_enrollment_owner','white_belt_payment_owner'))
    AND (SELECT count(*)=3 FROM pg_constraint WHERE conrelid=c.oid AND contype='u') AS safe
    FROM pg_class c WHERE c.oid='public.initial_white_belt_awards'::regclass`;
  if(row?.safe!==true) throw new Error("Initial belt security checkpoint failed.");
}
