BEGIN;
SET LOCAL lock_timeout='5s';
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;
CREATE FUNCTION public.oak_student_valid_id() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); result jsonb;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE') THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 SELECT jsonb_build_object('studentId',actor,'applicationId',a.id,'idType',p."validIdType",
  'front',(SELECT jsonb_build_object('id',d.id,'key',d."objectKey",'mimeType',d."mimeType",'byteSize',d."byteSize",'checksum',d.checksum)
    FROM public.registration_documents d WHERE d."applicationId"=a.id AND d.slot='VALID_ID' AND d.state='ATTACHED' AND NOT d."cleanupPending" LIMIT 1),
  'back',(SELECT jsonb_build_object('id',d.id,'key',d."objectKey",'mimeType',d."mimeType",'byteSize',d."byteSize",'checksum',d.checksum)
    FROM public.registration_documents d WHERE d."applicationId"=a.id AND d.slot='VALID_ID_BACK' AND d.state='ATTACHED' AND NOT d."cleanupPending" LIMIT 1)) INTO result
 FROM public.registration_applications a JOIN public.student_profiles p ON p."applicationId"=a.id
 WHERE a."currentUserId"=actor AND a."userId"=actor AND a.stage='SUBMITTED' LIMIT 1;
 RETURN result;
END;
$fn$;
REVOKE ALL ON FUNCTION public.oak_student_valid_id() FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_student_valid_id() TO oak_runtime;
RESET ROLE;
DO $acl$ DECLARE principal text; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_student_valid_id() FROM %I',principal);
 END LOOP;
END;
$acl$;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
