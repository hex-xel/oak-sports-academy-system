-- T019: owner-derived replacement lifecycle. Provider I/O and HTTP exposure follow separately.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
ALTER TABLE public.student_profile_photos ADD COLUMN "saveReceipt" JSONB;
ALTER TABLE public.student_profile_photos ADD CONSTRAINT profile_photo_receipt CHECK(
 ("savedAt" IS NULL AND "saveReceipt" IS NULL) OR
 ("savedAt" IS NOT NULL AND "saveReceipt" IS NOT NULL AND jsonb_typeof("saveReceipt")='object'
  AND "saveReceipt"-ARRAY['id','operationId','version','savedAt']='{}'::jsonb
  AND ("saveReceipt"->>'id') IS NOT DISTINCT FROM id::text
  AND ("saveReceipt"->>'operationId') IS NOT DISTINCT FROM "operationId"::text
  AND ("saveReceipt"->>'savedAt') IS NOT DISTINCT FROM to_char("savedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  AND jsonb_typeof("saveReceipt"->'version')='number' AND ("saveReceipt"->>'version')~'^[0-9]+$'
  AND ("saveReceipt"->>'version')::bigint BETWEEN 1 AND version));
GRANT UPDATE("saveReceipt") ON public.student_profile_photos TO oak_registration_owner;
GRANT EXECUTE ON FUNCTION public.oak_audit_head() TO oak_registration_owner;
CREATE POLICY profile_photo_audit_actor ON public.audit_logs FOR INSERT TO oak_registration_owner WITH CHECK(
 "userId"=public.oak_current_user_id() AND action='STUDENT_PROFILE_PHOTO_UPDATED' AND "targetEntity"='StudentProfilePhoto'
 AND EXISTS(SELECT 1 FROM public.student_profile_photos p WHERE p.id::text="targetId" AND p."userId"=public.oak_current_user_id()
   AND p.state='CURRENT' AND p."savedAt" IS NOT NULL));
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;
CREATE OR REPLACE FUNCTION public.oak_student_profile_photo() RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); result JSONB;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE') THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 SELECT jsonb_build_object('studentId',actor,'id',p.id,'key',p."objectKey",'mimeType',p."mimeType",'byteSize',p."byteSize",'checksum',p.checksum)
 INTO result FROM public.student_profile_photos p JOIN public.registration_applications a ON a.id=p."applicationId" AND a."userId"=p."userId"
 WHERE p."userId"=actor AND p.state='CURRENT' AND NOT p."cleanupPending" AND a."currentUserId"=actor AND a.stage='SUBMITTED';
 IF result IS NOT NULL THEN RETURN result; END IF;
 SELECT jsonb_build_object('studentId',actor,'id',d.id,'key',d."objectKey",'mimeType',d."mimeType",'byteSize',d."byteSize",'checksum',d.checksum)
 INTO result FROM public.registration_applications a JOIN public.registration_documents d ON d."applicationId"=a.id
 WHERE a."currentUserId"=actor AND a."userId"=actor AND a.stage='SUBMITTED' AND d.slot='PHOTO_2X2' AND d.state='ATTACHED' AND NOT d."cleanupPending"
 ORDER BY d.id LIMIT 1;
 RETURN result;
END $fn$;

CREATE FUNCTION public.oak_profile_photo_operation(p_action TEXT,p_operation UUID,p_id UUID,p_version INTEGER,p_payload JSONB)
RETURNS TABLE(outcome TEXT,payload JSONB)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); app public.registration_applications; photo public.student_profile_photos;
 current_photo JSONB; changed BOOLEAN:=false; checked TIMESTAMPTZ(3); saved JSONB; head TEXT; digest TEXT; audit_payload TEXT;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 PERFORM 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF p_action IS NULL OR p_action NOT IN('STAGE','READ','READY','SAVE','CANCEL') OR p_operation IS NULL THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.profile.photo:'||actor::text,0));
 SELECT a.* INTO app FROM public.registration_applications a WHERE a."currentUserId"=actor AND a."userId"=actor AND a.stage='SUBMITTED' FOR SHARE;
 IF app.id IS NULL THEN RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::jsonb; RETURN; END IF;
 SELECT p.* INTO photo FROM public.student_profile_photos p WHERE p."userId"=actor AND p."operationId"=p_operation FOR UPDATE;
 IF p_action='STAGE' THEN
  IF p_id IS NULL OR p_version IS NOT NULL OR p_payload IS NULL OR jsonb_typeof(p_payload)<>'object'
    OR p_payload-ARRAY['mimeType','byteSize','width','height','checksum']<>'{}'::jsonb
    OR jsonb_typeof(p_payload->'mimeType') IS DISTINCT FROM 'string' OR p_payload->>'mimeType' NOT IN('image/png','image/jpeg')
    OR jsonb_typeof(p_payload->'checksum') IS DISTINCT FROM 'string' OR (p_payload->>'checksum')!~'^[0-9a-f]{64}$'
    OR EXISTS(SELECT 1 FROM unnest(ARRAY['byteSize','width','height']) k WHERE jsonb_typeof(p_payload->k) IS DISTINCT FROM 'number'
      OR (p_payload->>k)!~'^[0-9]{1,8}$') THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
  IF (p_payload->>'byteSize')::integer NOT BETWEEN 5120 AND 5242880 OR (p_payload->>'width')::integer NOT BETWEEN 400 AND 8192
    OR (p_payload->>'height')::integer NOT BETWEEN 400 AND 8192 OR (p_payload->>'width')::bigint*(p_payload->>'height')::bigint>16000000 THEN
   RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
  IF photo.id IS NOT NULL THEN
   IF photo."applicationId"<>app.id OR photo.state='FAILED' OR photo."mimeType"<>p_payload->>'mimeType'
     OR photo."byteSize"<>(p_payload->>'byteSize')::integer OR photo.width<>(p_payload->>'width')::integer
     OR photo.height<>(p_payload->>'height')::integer OR photo.checksum<>p_payload->>'checksum' THEN
    RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  ELSE
   IF EXISTS(SELECT 1 FROM public.registration_documents d WHERE d.id=p_id) THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
   current_photo:=public.oak_student_profile_photo();
   INSERT INTO public.student_profile_photos(id,"userId","applicationId","operationId","replacesPhotoId","objectKey","mimeType","byteSize",width,height,checksum)
   VALUES(p_id,actor,app.id,p_operation,(current_photo->>'id')::uuid,app.id::text||'/'||p_id::text||CASE WHEN p_payload->>'mimeType'='image/png' THEN '.png' ELSE '.jpg' END,
     p_payload->>'mimeType',(p_payload->>'byteSize')::integer,(p_payload->>'width')::integer,(p_payload->>'height')::integer,p_payload->>'checksum') RETURNING * INTO photo;
   changed:=true;
  END IF;
 ELSE
  IF p_payload IS DISTINCT FROM '{}'::jsonb THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
  IF photo.id IS NULL OR (p_id IS NOT NULL AND p_id<>photo.id) THEN RETURN QUERY SELECT 'NOT_FOUND'::text,NULL::jsonb; RETURN; END IF;
  IF photo."applicationId"<>app.id THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  checked:=clock_timestamp();
  IF p_action='READ' THEN NULL;
  ELSIF p_action='SAVE' AND photo."savedAt" IS NOT NULL THEN NULL;
  ELSIF p_action='READY' AND photo.state IN('READY','CURRENT','RETIRED') THEN NULL;
  ELSIF p_action='CANCEL' AND photo.state='FAILED' THEN NULL;
  ELSE
   IF p_version IS NULL OR p_version<>photo.version OR photo.version=2147483647 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
   IF p_action='READY' AND photo.state='STAGED' THEN
    UPDATE public.student_profile_photos SET state='READY',version=version+1,"readyAt"=checked,"updatedAt"=checked WHERE id=photo.id RETURNING * INTO photo;
   ELSIF p_action='CANCEL' AND photo.state IN('STAGED','READY') THEN
    UPDATE public.student_profile_photos SET state='FAILED',version=version+1,"retiredAt"=checked,"cleanupPending"=true,"updatedAt"=checked WHERE id=photo.id RETURNING * INTO photo;
   ELSIF p_action='SAVE' AND photo.state='READY' THEN
    current_photo:=public.oak_student_profile_photo();
    IF (current_photo->>'id')::uuid IS DISTINCT FROM photo."replacesPhotoId" THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
    UPDATE public.student_profile_photos SET state='RETIRED',version=version+1,"retiredAt"=checked,"cleanupPending"=true,"updatedAt"=checked
      WHERE "userId"=actor AND state='CURRENT';
    saved:=jsonb_build_object('id',photo.id,'operationId',photo."operationId",'version',photo.version+1,
      'savedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
    UPDATE public.student_profile_photos SET state='CURRENT',version=version+1,"savedAt"=checked,"saveReceipt"=saved,"updatedAt"=checked WHERE id=photo.id RETURNING * INTO photo;
    audit_payload:=encode(sha256(convert_to(jsonb_build_object('photoId',photo.id,'replacesPhotoId',photo."replacesPhotoId")::text,'UTF8')),'hex');
    head:=public.oak_audit_head(); checked:=clock_timestamp();
    digest:=encode(sha256(convert_to(head||to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||actor::text||
      'STUDENT_PROFILE_PHOTO_UPDATED'||'StudentProfilePhoto'||photo.id::text||audit_payload,'UTF8')),'hex');
    INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
    VALUES(gen_random_uuid(),checked,actor,'STUDENT_PROFILE_PHOTO_UPDATED','StudentProfilePhoto',photo.id::text,audit_payload,head,digest);
   ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
   changed:=true;
  END IF;
 END IF;
 RETURN QUERY SELECT 'OK'::text,jsonb_build_object('photo',to_jsonb(photo),'changed',changed);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_profile_photo_operation(TEXT,UUID,UUID,INTEGER,JSONB) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_profile_photo_operation(TEXT,UUID,UUID,INTEGER,JSONB) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
DO $acl$ DECLARE principal TEXT; BEGIN
 FOREACH principal IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=principal) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_profile_photo_operation(TEXT,UUID,UUID,INTEGER,JSONB) FROM %I',principal);
  END IF;
 END LOOP;
END $acl$;
COMMIT;
