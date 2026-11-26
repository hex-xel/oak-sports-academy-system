import type {PrismaClient} from "@prisma/client";

/**
 * Verify private replacement-photo storage metadata without reading any Student records.
 * @param client Existing guarded database client; no connection or target is constructed here.
 * @returns Nothing if RLS, ownership constraints, uniqueness and runtime/platform isolation are intact.
 * @throws Static error for a missing or unsafe boundary. Performs catalog reads only.
 */
export async function checkProfilePhotoReplacementSecurity(client:PrismaClient):Promise<void>{
  const [row]=await client.$queryRaw<Array<{safe:boolean}>>`SELECT
    c.relrowsecurity AND NOT pg_has_role('oak_runtime',c.relowner,'MEMBER')
    AND NOT pg_has_role('oak_runtime','oak_registration_owner','MEMBER')
    AND NOT has_table_privilege('oak_runtime',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    AND NOT has_any_column_privilege('oak_runtime',c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
    AND NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role') AND
      (has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
       has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
    AND (SELECT count(*)=8 AND bool_and(convalidated) FROM pg_constraint WHERE conrelid=c.oid AND conname IN(
      'profile_photo_student','profile_photo_application_owner','profile_photo_metadata','profile_photo_version','profile_photo_state','profile_photo_cleanup','profile_photo_dates','profile_photo_receipt'))
    AND EXISTS(SELECT 1 FROM pg_index i JOIN pg_class idx ON idx.oid=i.indexrelid
      WHERE i.indrelid=c.oid AND idx.relname='profile_photo_current' AND i.indisunique AND i.indisvalid AND i.indpred IS NOT NULL)
    AND EXISTS(SELECT 1 FROM pg_index i JOIN pg_class idx ON idx.oid=i.indexrelid
      WHERE i.indrelid=c.oid AND idx.relname='profile_photo_cleanup_due' AND i.indisvalid AND i.indpred IS NOT NULL) AS safe
    FROM pg_class c WHERE c.oid='public.student_profile_photos'::regclass`;
  if(row?.safe!==true) throw new Error("Profile photo replacement security checkpoint failed.");
}
