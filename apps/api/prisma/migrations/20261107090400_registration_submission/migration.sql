-- T015. Consent precedes uploads; final profile, attachments, submission and audit are atomic.
BEGIN;
GRANT INSERT ON public.consent_evidence, public.student_profiles TO oak_registration_owner;
CREATE POLICY registration_consent_owner_insert ON public.consent_evidence FOR INSERT TO oak_registration_owner
  WITH CHECK ("applicationId"=public.oak_current_registration_id(true));
CREATE POLICY registration_profile_owner_insert ON public.student_profiles FOR INSERT TO oak_registration_owner
  WITH CHECK ("applicationId"=public.oak_current_registration_id(true));

-- No profile/file input; immutable approved agreements and original server receipt only.
CREATE FUNCTION public.oak_registration_agreements(p_operation UUID,p_policy TEXT,p_waiver BOOLEAN,p_fitness BOOLEAN,p_terms BOOLEAN,p_audit TEXT)
RETURNS TABLE(outcome TEXT,"consentId" UUID,"acceptedAt" TIMESTAMPTZ(3))
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $fn$
DECLARE app UUID; app_stage TEXT; existing public.consent_evidence%ROWTYPE; consent_id UUID:=gen_random_uuid(); accepted TIMESTAMPTZ(3);
BEGIN
  app:=public.oak_current_registration_id(true);
  IF app IS NULL THEN RAISE EXCEPTION 'Registration authorization required' USING ERRCODE='28000'; END IF;
  SELECT a.stage::text INTO app_stage FROM public.registration_applications a WHERE a.id=app FOR UPDATE;
  IF app_stage<>'DRAFT' OR p_operation IS NULL OR p_policy IS DISTINCT FROM 'registration-2026-11-06'
    OR p_waiver IS DISTINCT FROM true OR p_fitness IS DISTINCT FROM true OR p_terms IS DISTINCT FROM true THEN
    RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid,NULL::timestamptz; RETURN;
  END IF;
  SELECT c.* INTO existing FROM public.consent_evidence c WHERE c."operationId"=p_operation;
  IF FOUND THEN
    IF existing."applicationId"=app THEN
      RETURN QUERY SELECT 'OK'::text,existing.id,existing."acceptedAt";
    ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid,NULL::timestamptz; END IF;
    RETURN;
  END IF;
  -- Strict ordering even when two accepted operations land within one millisecond.
  SELECT greatest(clock_timestamp(),coalesce(max(c."acceptedAt")+interval '1 millisecond',clock_timestamp()))
    INTO accepted FROM public.consent_evidence c WHERE c."applicationId"=app;
  INSERT INTO public.consent_evidence(id,"applicationId","operationId","policyVersion",waiver,fitness,terms,"acceptedAt")
    VALUES(consent_id,app,p_operation,p_policy,true,true,true,accepted);
  PERFORM public.oak_registration_append_audit('REGISTRATION_AGREEMENTS_ACCEPTED',p_audit);
  RETURN QUERY SELECT 'OK'::text,consent_id,accepted;
EXCEPTION WHEN unique_violation THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid,NULL::timestamptz;
END
$fn$;

-- Profile is a strict bounded JSON object, never arbitrary SQL/authority or a storage key.
-- Server statement time in Asia/Manila determines age; caller cannot supply age/date/status.
CREATE FUNCTION public.oak_registration_submit(p_operation UUID,p_consent UUID,p_photo UUID,p_id UUID,
  p_profile JSONB,p_hash TEXT,p_audit TEXT)
RETURNS TABLE(outcome TEXT,"receiptId" UUID,"submittedAt" TIMESTAMPTZ(3))
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $fn$
DECLARE app UUID; application public.registration_applications%ROWTYPE; current_consent UUID;
  submitted TIMESTAMPTZ(3); submission_date DATE; birth_date DATE; age_years INTEGER;
  field TEXT; maximum INTEGER; guardian JSONB; document_count INTEGER;
BEGIN
  app:=public.oak_current_registration_id(true);
  IF app IS NULL THEN RAISE EXCEPTION 'Registration authorization required' USING ERRCODE='28000'; END IF;
  SELECT a.* INTO application FROM public.registration_applications a WHERE a.id=app FOR UPDATE;
  IF p_operation IS NULL OR p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT 'INVALID'::text,NULL::uuid,NULL::timestamptz; RETURN;
  END IF;
  IF application.stage='SUBMITTED' THEN
    IF application."submitOperationId"=p_operation AND application."submissionHash"=p_hash THEN
      RETURN QUERY SELECT 'OK'::text,app,application."submittedAt";
    ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid,NULL::timestamptz; END IF;
    RETURN;
  END IF;
  IF application.stage<>'DRAFT' OR application.status<>'NEW' THEN
    RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid,NULL::timestamptz; RETURN;
  END IF;
  IF p_profile IS NULL OR jsonb_typeof(p_profile)<>'object' OR
    EXISTS(SELECT 1 FROM jsonb_object_keys(p_profile) k WHERE k NOT IN
      ('firstName','middleName','surname','gender','dateOfBirth','mobile','houseAndLot','barangay','municipality','province','guardian','validIdType')) THEN
    RETURN QUERY SELECT 'INVALID'::text,NULL::uuid,NULL::timestamptz; RETURN;
  END IF;
  FOREACH field IN ARRAY ARRAY['firstName','surname','gender','dateOfBirth','mobile','houseAndLot','barangay','municipality','province','validIdType'] LOOP
    maximum:=CASE field WHEN 'houseAndLot' THEN 255 WHEN 'gender' THEN 10 WHEN 'dateOfBirth' THEN 10
      WHEN 'mobile' THEN 10 WHEN 'validIdType' THEN 30 ELSE 100 END;
    IF jsonb_typeof(p_profile->field) IS DISTINCT FROM 'string' OR length(btrim(p_profile->>field))=0
      OR length(p_profile->>field)>maximum THEN
      RETURN QUERY SELECT 'INVALID'::text,NULL::uuid,NULL::timestamptz; RETURN;
    END IF;
  END LOOP;
  IF (p_profile ? 'middleName' AND (jsonb_typeof(p_profile->'middleName') IS DISTINCT FROM 'string' OR length(p_profile->>'middleName')>100))
    OR p_profile->>'gender' NOT IN ('male','female') OR p_profile->>'mobile' !~ '^9[0-9]{9}$'
    OR p_profile->>'validIdType' NOT IN ('philid','passport','drivers-license','school-id','other')
    OR p_profile->>'dateOfBirth' !~ '^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
    RETURN QUERY SELECT 'INVALID'::text,NULL::uuid,NULL::timestamptz; RETURN;
  END IF;
  BEGIN
    birth_date:=(p_profile->>'dateOfBirth')::date;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
    RETURN QUERY SELECT 'INVALID'::text,NULL::uuid,NULL::timestamptz; RETURN;
  END;
  submitted:=clock_timestamp();
  submission_date:=(submitted AT TIME ZONE 'Asia/Manila')::date;
  IF birth_date>submission_date OR to_char(birth_date,'YYYY-MM-DD')<>p_profile->>'dateOfBirth' THEN
    RETURN QUERY SELECT 'INVALID'::text,NULL::uuid,NULL::timestamptz; RETURN;
  END IF;
  age_years:=extract(year FROM age(submission_date,birth_date))::integer;
  guardian:=p_profile->'guardian';
  IF age_years<18 THEN
    IF guardian IS NULL OR jsonb_typeof(guardian)<>'object' THEN
      RETURN QUERY SELECT 'INVALID'::text,NULL::uuid,NULL::timestamptz; RETURN;
    END IF;
    IF EXISTS(SELECT 1 FROM jsonb_object_keys(guardian) k WHERE k NOT IN ('name','relationship','occupation','contact')) THEN
      RETURN QUERY SELECT 'INVALID'::text,NULL::uuid,NULL::timestamptz; RETURN;
    END IF;
    FOREACH field IN ARRAY ARRAY['name','relationship','occupation','contact'] LOOP
      maximum:=CASE field WHEN 'name' THEN 200 WHEN 'occupation' THEN 100 WHEN 'relationship' THEN 20 ELSE 10 END;
      IF jsonb_typeof(guardian->field) IS DISTINCT FROM 'string' OR length(btrim(guardian->>field))=0 OR length(guardian->>field)>maximum THEN
        RETURN QUERY SELECT 'INVALID'::text,NULL::uuid,NULL::timestamptz; RETURN;
      END IF;
    END LOOP;
    IF guardian->>'relationship' NOT IN ('parent','aunt-uncle','sibling','other') OR guardian->>'contact' !~ '^9[0-9]{9}$' THEN
      RETURN QUERY SELECT 'INVALID'::text,NULL::uuid,NULL::timestamptz; RETURN;
    END IF;
  ELSIF guardian IS NOT NULL THEN
    RETURN QUERY SELECT 'INVALID'::text,NULL::uuid,NULL::timestamptz; RETURN;
  END IF;
  SELECT c.id INTO current_consent FROM public.consent_evidence c WHERE c."applicationId"=app
    AND c."policyVersion"='registration-2026-11-06' AND c.waiver AND c.fitness AND c.terms
    ORDER BY c."acceptedAt" DESC,c.id DESC LIMIT 1;
  IF current_consent IS NULL OR p_consent IS DISTINCT FROM current_consent OR p_photo IS NULL OR p_id IS NULL OR p_photo=p_id THEN
    RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid,NULL::timestamptz; RETURN;
  END IF;
  PERFORM 1 FROM public.registration_documents d WHERE d."applicationId"=app AND d.id IN (p_photo,p_id) ORDER BY d.id FOR UPDATE;
  SELECT count(*)::integer INTO document_count FROM public.registration_documents d WHERE d."applicationId"=app
    AND d."consentId"=p_consent AND d.state='READY' AND NOT d."cleanupPending"
    AND ((d.id=p_photo AND d.slot='PHOTO_2X2') OR (d.id=p_id AND d.slot='VALID_ID'));
  IF document_count<>2 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid,NULL::timestamptz; RETURN; END IF;
  INSERT INTO public.student_profiles(id,"applicationId","firstName","middleName",surname,gender,"dateOfBirth","ageAtSubmission",
    mobile,"houseAndLot",barangay,municipality,province,"guardianName","guardianRelationship","guardianOccupation","guardianContact","validIdType")
    VALUES(gen_random_uuid(),app,btrim(p_profile->>'firstName'),nullif(btrim(p_profile->>'middleName'),''),btrim(p_profile->>'surname'),
      p_profile->>'gender',birth_date,age_years,p_profile->>'mobile',btrim(p_profile->>'houseAndLot'),btrim(p_profile->>'barangay'),
      btrim(p_profile->>'municipality'),btrim(p_profile->>'province'),btrim(guardian->>'name'),guardian->>'relationship',
      btrim(guardian->>'occupation'),guardian->>'contact',p_profile->>'validIdType');
  UPDATE public.registration_documents SET state='ATTACHED',"updatedAt"=submitted WHERE id IN (p_photo,p_id) AND "applicationId"=app;
  UPDATE public.registration_applications SET stage='SUBMITTED',"submitOperationId"=p_operation,"submissionHash"=p_hash,
    "submittedAt"=submitted,"updatedAt"=submitted,version=version+1 WHERE id=app;
  PERFORM public.oak_registration_append_audit('REGISTRATION_SUBMITTED',p_audit);
  RETURN QUERY SELECT 'OK'::text,app,submitted;
EXCEPTION WHEN unique_violation THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid,NULL::timestamptz;
END
$fn$;

DO $acl$
DECLARE routine regprocedure; api_role TEXT;
BEGIN
  GRANT CREATE ON SCHEMA public TO oak_registration_owner;
  FOR routine IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname IN ('oak_registration_agreements','oak_registration_submit') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',routine);
    FOREACH api_role IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=api_role) THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',routine,api_role); END IF;
    END LOOP;
    EXECUTE format('ALTER FUNCTION %s OWNER TO oak_registration_owner',routine);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO oak_runtime',routine);
  END LOOP;
  REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
END
$acl$;
COMMIT;
