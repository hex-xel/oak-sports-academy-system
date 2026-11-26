BEGIN;
CREATE OR REPLACE FUNCTION public.oak_registration_document_prepare(p_id UUID,p_operation UUID,p_consent UUID,p_slot TEXT,
  p_mime TEXT,p_size INTEGER,p_width INTEGER,p_height INTEGER,p_checksum TEXT)
RETURNS TABLE(outcome TEXT,"documentId" UUID,"objectKey" TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $fn$
DECLARE app UUID; current_consent UUID; existing public.registration_documents%ROWTYPE; app_stage TEXT;
BEGIN
  app := public.oak_current_registration_id(true);
  IF app IS NULL THEN RAISE EXCEPTION 'Registration authorization required' USING ERRCODE='28000'; END IF;
  SELECT a.stage::text INTO app_stage FROM public.registration_applications a WHERE a.id=app FOR UPDATE;
  IF app_stage <> 'DRAFT' THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid,NULL::text; RETURN; END IF;
  SELECT c.id INTO current_consent FROM public.consent_evidence c WHERE c."applicationId"=app
    AND c."policyVersion"='registration-2026-11-06' AND c.waiver AND c.fitness AND c.terms
    ORDER BY c."acceptedAt" DESC,c.id DESC LIMIT 1;
  IF current_consent IS NULL OR p_consent IS DISTINCT FROM current_consent OR p_id IS NULL OR p_operation IS NULL
    OR p_slot IS NULL OR p_slot NOT IN ('PHOTO_2X2','VALID_ID','VALID_ID_BACK') OR p_mime IS NULL OR p_mime NOT IN ('image/jpeg','image/png')
    OR p_size IS NULL OR p_size NOT BETWEEN 5120 AND 5242880 OR p_width IS NULL OR p_height IS NULL
    OR p_width NOT BETWEEN 400 AND 8192 OR p_height NOT BETWEEN 400 AND 8192
    OR p_width::bigint*p_height::bigint > 16000000 OR p_checksum IS NULL OR p_checksum !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid,NULL::text; RETURN;
  END IF;
  SELECT d.* INTO existing FROM public.registration_documents d WHERE d."operationId"=p_operation;
  IF FOUND THEN
    IF existing."applicationId"=app AND existing."consentId"=p_consent AND existing.slot::text=p_slot
      AND existing."mimeType"=p_mime AND existing."byteSize"=p_size AND existing.width=p_width
      AND existing.height=p_height AND existing.checksum=p_checksum AND existing.state='READY' AND NOT existing."cleanupPending" THEN
      RETURN QUERY SELECT 'READY'::text,existing.id,existing."objectKey"::text;
    ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid,NULL::text;
    END IF;
    RETURN;
  END IF;
  INSERT INTO public.registration_documents(id,"applicationId","consentId","operationId",slot,state,"objectKey",
    "mimeType","byteSize",width,height,checksum,"updatedAt")
    VALUES(p_id,app,p_consent,p_operation,p_slot::public."RegistrationDocumentSlot",'PENDING',
      app::text||'/'||p_id::text||CASE WHEN p_mime='image/png' THEN '.png' ELSE '.jpg' END,
      p_mime,p_size,p_width,p_height,p_checksum,clock_timestamp());
  RETURN QUERY SELECT 'OK'::text,d.id,d."objectKey"::text FROM public.registration_documents d WHERE d.id=p_id;
EXCEPTION WHEN unique_violation THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid,NULL::text;
END
$fn$;

GRANT CREATE ON SCHEMA public TO oak_registration_owner;
CREATE FUNCTION public.oak_registration_attach_id_back(p_document uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app uuid := public.oak_current_registration_id(true);
  application public.registration_applications%ROWTYPE;
  consent uuid; document public.registration_documents%ROWTYPE;
BEGIN
  IF app IS NULL THEN RAISE EXCEPTION 'Registration authorization required' USING ERRCODE='28000'; END IF;
  SELECT * INTO application FROM public.registration_applications WHERE id=app FOR UPDATE;
  IF application.stage<>'SUBMITTED' OR application.status<>'NEW' THEN RETURN false; END IF;
  SELECT c.id INTO consent FROM public.consent_evidence c WHERE c."applicationId"=app
    AND c."policyVersion"='registration-2026-11-06' AND c.waiver AND c.fitness AND c.terms
    ORDER BY c."acceptedAt" DESC,c.id DESC LIMIT 1;
  SELECT * INTO document FROM public.registration_documents WHERE id=p_document AND "applicationId"=app FOR UPDATE;
  IF NOT FOUND OR document.slot<>'VALID_ID_BACK' OR document."consentId" IS DISTINCT FROM consent
    OR document.state NOT IN ('READY','ATTACHED') OR document."cleanupPending" THEN RETURN false; END IF;
  UPDATE public.registration_documents SET state='ATTACHED',"updatedAt"=application."submittedAt" WHERE id=p_document;
  RETURN true;
END;
$fn$;
ALTER FUNCTION public.oak_registration_attach_id_back(uuid) OWNER TO oak_registration_owner;
REVOKE ALL ON FUNCTION public.oak_registration_attach_id_back(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_registration_attach_id_back(uuid) TO oak_runtime;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
