-- Only the current submitted registration's attached 2x2 photo is available to its Student.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
GRANT EXECUTE ON FUNCTION public.oak_current_user_id() TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;
CREATE FUNCTION public.oak_student_profile_photo() RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); result JSONB;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE') THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 SELECT jsonb_build_object('studentId',actor,'id',d.id,'key',d."objectKey",'mimeType',d."mimeType",
  'byteSize',d."byteSize",'checksum',d.checksum) INTO result
 FROM public.registration_applications a JOIN public.registration_documents d ON d."applicationId"=a.id
 WHERE a."currentUserId"=actor AND a."userId"=actor AND a.stage='SUBMITTED'
  AND d.slot='PHOTO_2X2' AND d.state='ATTACHED' AND NOT d."cleanupPending"
 ORDER BY d.id LIMIT 1;
 RETURN result;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_student_profile_photo() FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE principal TEXT; BEGIN
 FOREACH principal IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=principal) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_student_profile_photo() FROM %I',principal);
  END IF;
 END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION public.oak_student_profile_photo() TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
