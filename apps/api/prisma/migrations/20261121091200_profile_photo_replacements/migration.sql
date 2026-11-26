-- T019 foundation only: registration attachments remain immutable and remain the reader fallback.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
CREATE TABLE public.student_profile_photos (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), "userId" UUID NOT NULL, "applicationId" UUID NOT NULL,
 "operationId" UUID NOT NULL, "replacesPhotoId" UUID, "objectKey" VARCHAR(255) NOT NULL UNIQUE,
 "mimeType" VARCHAR(10) NOT NULL, "byteSize" INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
 checksum CHAR(64) NOT NULL, state VARCHAR(8) NOT NULL DEFAULT 'STAGED', version INTEGER NOT NULL DEFAULT 1,
 "cleanupPending" BOOLEAN NOT NULL DEFAULT false, "cleanedAt" TIMESTAMPTZ(3),
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(), "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 "readyAt" TIMESTAMPTZ(3), "savedAt" TIMESTAMPTZ(3), "retiredAt" TIMESTAMPTZ(3),
 UNIQUE("userId","operationId"),
 CONSTRAINT profile_photo_student FOREIGN KEY("userId") REFERENCES public.users(id) ON DELETE RESTRICT,
 CONSTRAINT profile_photo_application_owner FOREIGN KEY("applicationId","userId") REFERENCES public.registration_applications(id,"userId") ON DELETE RESTRICT,
 CONSTRAINT profile_photo_metadata CHECK(
  "mimeType" IN('image/png','image/jpeg') AND "byteSize" BETWEEN 5120 AND 5242880
  AND width BETWEEN 400 AND 8192 AND height BETWEEN 400 AND 8192 AND width::bigint*height::bigint<=16000000
  AND checksum ~ '^[0-9a-f]{64}$'
  AND "objectKey"="applicationId"::text||'/'||id::text||CASE WHEN "mimeType"='image/png' THEN '.png' ELSE '.jpg' END
  AND ("replacesPhotoId" IS NULL OR "replacesPhotoId"<>id)),
 CONSTRAINT profile_photo_version CHECK(version>=1),
 CONSTRAINT profile_photo_state CHECK(
  (state='STAGED' AND "readyAt" IS NULL AND "savedAt" IS NULL AND "retiredAt" IS NULL) OR
  (state='READY' AND "readyAt" IS NOT NULL AND "savedAt" IS NULL AND "retiredAt" IS NULL) OR
  (state='CURRENT' AND "readyAt" IS NOT NULL AND "savedAt" IS NOT NULL AND "retiredAt" IS NULL AND NOT "cleanupPending") OR
  (state='RETIRED' AND "readyAt" IS NOT NULL AND "savedAt" IS NOT NULL AND "retiredAt" IS NOT NULL) OR
  (state='FAILED' AND "savedAt" IS NULL AND "retiredAt" IS NOT NULL)),
 CONSTRAINT profile_photo_cleanup CHECK(
  (NOT "cleanupPending" OR state IN('RETIRED','FAILED')) AND
  ("cleanedAt" IS NULL OR (state IN('RETIRED','FAILED') AND NOT "cleanupPending"))),
 CONSTRAINT profile_photo_dates CHECK(
  "updatedAt">="createdAt" AND ("readyAt" IS NULL OR "readyAt">="createdAt") AND
  ("savedAt" IS NULL OR "savedAt">="readyAt") AND ("retiredAt" IS NULL OR "retiredAt">=coalesce("savedAt","readyAt","createdAt"))
  AND ("cleanedAt" IS NULL OR "cleanedAt">="retiredAt"))
);
CREATE UNIQUE INDEX profile_photo_current ON public.student_profile_photos("userId") WHERE state='CURRENT';
CREATE INDEX profile_photo_own_history ON public.student_profile_photos("userId","createdAt",id);
ALTER TABLE public.student_profile_photos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.student_profile_photos FROM PUBLIC,oak_runtime,oak_registration_owner;
GRANT SELECT,INSERT ON public.student_profile_photos TO oak_registration_owner;
GRANT UPDATE(state,version,"readyAt","savedAt","retiredAt","cleanupPending","cleanedAt","updatedAt") ON public.student_profile_photos TO oak_registration_owner;
CREATE POLICY profile_photo_internal ON public.student_profile_photos TO oak_registration_owner USING(true) WITH CHECK(true);
DO $acl$ DECLARE principal TEXT; BEGIN
 FOREACH principal IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=principal) THEN
   EXECUTE format('REVOKE ALL ON public.student_profile_photos FROM %I',principal);
  END IF;
 END LOOP;
END $acl$;
COMMIT;
