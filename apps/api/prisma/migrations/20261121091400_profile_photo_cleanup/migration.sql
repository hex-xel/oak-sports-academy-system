-- Replacement tombstones are retained and revisited: provider writes may complete after cancellation.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
CREATE INDEX profile_photo_cleanup_due ON public.student_profile_photos("updatedAt",id)
 WHERE state IN('STAGED','READY','FAILED','RETIRED');
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;
CREATE FUNCTION public.oak_profile_photo_cleanup_candidates()
RETURNS TABLE(id UUID,"objectKey" TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE candidate RECORD; photo public.student_profile_photos; checked TIMESTAMPTZ(3):=clock_timestamp();
BEGIN
 -- Fixed server policy; callers cannot choose an owner, key, cutoff or unbounded batch.
 FOR candidate IN SELECT p.id,p."userId" FROM public.student_profile_photos p
  WHERE (p.state IN('STAGED','READY') AND p."updatedAt"<checked-interval '24 hours' AND p.version<2147483647)
   OR (p.state IN('FAILED','RETIRED') AND p."retiredAt"<checked-interval '10 minutes'
    AND p."updatedAt"<checked-interval '5 minutes'
    AND (p."cleanupPending" OR p."cleanedAt"<checked-interval '24 hours'))
  ORDER BY p."updatedAt",p.id LIMIT 25
 LOOP
  -- Match Student SAVE/CANCEL lock order; do not wait on an interactive edit.
  IF NOT pg_try_advisory_xact_lock(hashtextextended('oak.profile.photo:'||candidate."userId"::text,0)) THEN CONTINUE; END IF;
  SELECT p.* INTO photo FROM public.student_profile_photos p WHERE p.id=candidate.id FOR UPDATE SKIP LOCKED;
  IF photo.id IS NULL THEN CONTINUE; END IF;
  IF EXISTS(SELECT 1 FROM public.registration_documents d WHERE d."objectKey"=photo."objectKey") THEN CONTINUE; END IF;
  IF photo.state IN('STAGED','READY') AND photo."updatedAt"<checked-interval '24 hours' AND photo.version<2147483647 THEN
   UPDATE public.student_profile_photos p SET state='FAILED',version=p.version+1,"retiredAt"=checked,
    "cleanupPending"=true,"updatedAt"=checked WHERE p.id=photo.id;
   -- Give newly expired attempts the same grace period as explicit cancellations.
   CONTINUE;
  END IF;
  IF photo.state IN('FAILED','RETIRED') AND photo."retiredAt"<checked-interval '10 minutes'
    AND photo."updatedAt"<checked-interval '5 minutes'
    AND (photo."cleanupPending" OR photo."cleanedAt"<checked-interval '24 hours') THEN
   UPDATE public.student_profile_photos p SET "cleanupPending"=true,"cleanedAt"=NULL,"updatedAt"=checked WHERE p.id=photo.id;
   RETURN QUERY SELECT photo.id,photo."objectKey"::text;
  END IF;
 END LOOP;
END $fn$;
CREATE FUNCTION public.oak_finish_profile_photo_cleanup(p_id UUID,p_key TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 UPDATE public.student_profile_photos p SET "cleanupPending"=false,"cleanedAt"=clock_timestamp(),"updatedAt"=clock_timestamp()
 WHERE p.id=p_id AND p."objectKey"=p_key AND p.state IN('FAILED','RETIRED') AND p."cleanupPending"
  AND p."retiredAt"<clock_timestamp()-interval '10 minutes'
  AND NOT EXISTS(SELECT 1 FROM public.registration_documents d WHERE d."objectKey"=p."objectKey");
 RETURN FOUND;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_profile_photo_cleanup_candidates(),public.oak_finish_profile_photo_cleanup(UUID,TEXT) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_profile_photo_cleanup_candidates(),public.oak_finish_profile_photo_cleanup(UUID,TEXT) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
DO $acl$ DECLARE principal TEXT; BEGIN
 FOREACH principal IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=principal) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_profile_photo_cleanup_candidates(),public.oak_finish_profile_photo_cleanup(UUID,TEXT) FROM %I',principal);
  END IF;
 END LOOP;
END $acl$;
COMMIT;
