-- T014. Narrow verified-applicant upload interfaces; Storage I/O is never transactional SQL.
BEGIN;
ALTER TABLE public.registration_documents ADD COLUMN "cleanupPending" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.registration_documents ADD CONSTRAINT registration_document_cleanup
  CHECK (NOT "cleanupPending" OR state = 'PENDING');
GRANT SELECT ON public.consent_evidence, public.registration_documents TO oak_registration_owner;
GRANT INSERT, UPDATE ON public.registration_documents TO oak_registration_owner;
CREATE POLICY registration_document_owner_read ON public.registration_documents FOR SELECT TO oak_registration_owner USING (true);
CREATE POLICY registration_document_owner_insert ON public.registration_documents FOR INSERT TO oak_registration_owner
  WITH CHECK ("applicationId" = public.oak_current_registration_id(true));
CREATE POLICY registration_document_owner_update ON public.registration_documents FOR UPDATE TO oak_registration_owner
  USING ("applicationId" = public.oak_current_registration_id(true))
  WITH CHECK ("applicationId" = public.oak_current_registration_id(true));
CREATE POLICY registration_consent_owner_read ON public.consent_evidence FOR SELECT TO oak_registration_owner USING (true);

-- Reserve once under the application lock. No arbitrary object key/application ID accepted.
-- Returns OK for the sole writer, READY for an identical completed replay, CONFLICT otherwise.
CREATE FUNCTION public.oak_registration_document_prepare(p_id UUID,p_operation UUID,p_consent UUID,p_slot TEXT,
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
    OR p_slot IS NULL OR p_slot NOT IN ('PHOTO_2X2','VALID_ID') OR p_mime IS NULL OR p_mime NOT IN ('image/jpeg','image/png')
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

-- Only a successful storage acknowledgement may call this; ready mutation/audit commit together.
CREATE FUNCTION public.oak_registration_document_ready(p_id UUID,p_audit TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $fn$
DECLARE app UUID; document public.registration_documents%ROWTYPE; current_consent UUID; app_stage TEXT;
BEGIN
  app := public.oak_current_registration_id(true);
  IF app IS NULL THEN RAISE EXCEPTION 'Registration authorization required' USING ERRCODE='28000'; END IF;
  SELECT a.stage::text INTO app_stage FROM public.registration_applications a WHERE a.id=app FOR UPDATE;
  SELECT d.* INTO document FROM public.registration_documents d WHERE d.id=p_id AND d."applicationId"=app FOR UPDATE;
  IF NOT FOUND OR app_stage <> 'DRAFT' OR document."cleanupPending" THEN RETURN false; END IF;
  SELECT c.id INTO current_consent FROM public.consent_evidence c WHERE c."applicationId"=app
    AND c."policyVersion"='registration-2026-11-06' AND c.waiver AND c.fitness AND c.terms
    ORDER BY c."acceptedAt" DESC,c.id DESC LIMIT 1;
  IF document."consentId" IS DISTINCT FROM current_consent THEN RETURN false; END IF;
  IF document.state='READY' THEN RETURN true; END IF;
  IF document.state<>'PENDING' THEN RETURN false; END IF;
  UPDATE public.registration_documents SET state='READY',"updatedAt"=clock_timestamp() WHERE id=p_id;
  PERFORM public.oak_registration_append_audit('REGISTRATION_DOCUMENT_READY',p_audit);
  RETURN true;
END
$fn$;

-- Atomically disqualify only an owned PENDING attempt before compensation. Never READY/ATTACHED.
-- Retain the row even after deletion: a timed-out remote write can complete after local cleanup.
CREATE FUNCTION public.oak_registration_document_cleanup(p_id UUID) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $fn$
DECLARE app UUID; object_key TEXT;
BEGIN
  app := public.oak_current_registration_id(true);
  IF app IS NULL THEN RAISE EXCEPTION 'Registration authorization required' USING ERRCODE='28000'; END IF;
  PERFORM 1 FROM public.registration_applications a WHERE a.id=app FOR UPDATE;
  UPDATE public.registration_documents d SET "cleanupPending"=true,"updatedAt"=clock_timestamp()
    WHERE d.id=p_id AND d."applicationId"=app AND d.state='PENDING' RETURNING d."objectKey" INTO object_key;
  RETURN object_key;
END
$fn$;

-- Function owner is a NOLOGIN/non-BYPASSRLS role; runtime receives EXECUTE only.
DO $acl$
DECLARE routine regprocedure; api_role TEXT;
BEGIN
  GRANT CREATE ON SCHEMA public TO oak_registration_owner;
  FOR routine IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname IN ('oak_registration_document_prepare','oak_registration_document_ready','oak_registration_document_cleanup') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',routine);
    FOREACH api_role IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=api_role) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',routine,api_role);
      END IF;
    END LOOP;
    EXECUTE format('ALTER FUNCTION %s OWNER TO oak_registration_owner',routine);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO oak_runtime',routine);
  END LOOP;
  REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
END
$acl$;
COMMIT;
