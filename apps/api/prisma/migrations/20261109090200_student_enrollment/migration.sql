-- T006-T008: first Group checkout and Pending claims only; no paid activation.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

GRANT INSERT ON public.audit_logs TO oak_enrollment_owner;
CREATE POLICY enrollment_audit_insert ON public.audit_logs FOR INSERT TO oak_enrollment_owner
 WITH CHECK ("userId" = public.oak_current_user_id());
GRANT EXECUTE ON FUNCTION public.oak_audit_head() TO oak_enrollment_owner;
-- Row locking requires UPDATE privilege, but no enrollment procedure edits applications.
GRANT UPDATE(id) ON public.registration_applications TO oak_enrollment_owner;
CREATE POLICY enrollment_application_lock ON public.registration_applications FOR UPDATE TO oak_enrollment_owner
 USING(true) WITH CHECK(true);

-- Private helpers are not runtime entry points. Always acquire the per-Student lock
-- before the application row, then any offer/payment row, then the global audit head.
CREATE FUNCTION public.oak_enrollment_student(p_first BOOLEAN DEFAULT true) RETURNS public.registration_applications
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID := public.oak_current_user_id(); app public.registration_applications;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.enrollment:'||actor::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN
  RAISE EXCEPTION 'Session required' USING ERRCODE='28000';
 END IF;
 SELECT * INTO app FROM public.registration_applications WHERE "userId"=actor FOR SHARE;
 IF app.id IS NULL OR app.stage<>'SUBMITTED' OR app.status NOT IN('APPROVED','ENROLLED')
  OR (p_first AND (app.status<>'APPROVED' OR EXISTS(SELECT 1 FROM public.student_enrollments WHERE "userId"=actor))) THEN
  RAISE EXCEPTION 'First enrollment unavailable' USING ERRCODE='P0001';
 END IF;
 RETURN app;
END $fn$;

CREATE FUNCTION public.oak_enrollment_audit(p_action TEXT,p_target UUID,p_payload TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); head TEXT; recorded TIMESTAMPTZ(3); digest TEXT;
BEGIN
 IF actor IS NULL OR p_action NOT IN('ENROLLMENT_CHECKOUT_CREATED','ENROLLMENT_PAYMENT_SUBMITTED')
  OR p_action IS NULL OR p_target IS NULL OR p_payload IS NULL OR p_payload!~'^[0-9a-f]{64}$' THEN
  RAISE EXCEPTION 'Invalid audit event' USING ERRCODE='22023';
 END IF;
 head:=public.oak_audit_head(); recorded:=clock_timestamp();
 -- Source: oak_guard_audit_insert's exact approved UTC millisecond hash formula.
 digest:=encode(sha256(convert_to(head||to_char(recorded AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||
  actor::text||p_action||'Enrollment'||p_target::text||p_payload,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
 VALUES(gen_random_uuid(),recorded,actor,p_action,'Enrollment',p_target::text,p_payload,head,digest);
END $fn$;

-- Defaults initialize only once on authenticated catalog access. ON CONFLICT never
-- replaces Admin revisions; test fixtures explicitly own these synthetic catalog IDs.
CREATE FUNCTION public.oak_enrollment_offers() RETURNS SETOF public.training_offers
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app public.registration_applications;
BEGIN
 app:=public.oak_enrollment_student();
 INSERT INTO public.training_offers(id,code,"studentType","amountDueCentavos","includesUniform","updatedAt") VALUES
 ('00400000-0000-4000-8000-000000000001','MODULE_1_GROUP','NEW_WHITE_BELT',649900,true,now()),
 ('00400000-0000-4000-8000-000000000002','EXPERIENCED_GROUP_UNIFORM','EXPERIENCED',550000,true,now()),
 ('00400000-0000-4000-8000-000000000003','EXPERIENCED_GROUP_NO_UNIFORM','EXPERIENCED',399900,false,now())
 ON CONFLICT(code) DO NOTHING;
 RETURN QUERY SELECT o.* FROM public.training_offers o WHERE o.enabled AND o."studentType"=app."studentType" ORDER BY o.code;
END $fn$;

CREATE FUNCTION public.oak_enrollment_checkout(p_operation UUID,p_offer UUID,p_version INTEGER,
 p_frequency INTEGER,p_availability TEXT,p_program TEXT,p_destination JSONB)
RETURNS TABLE(outcome TEXT,"recordId" UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app public.registration_applications; offer public.training_offers; existing public.enrollment_checkouts;
 digest TEXT; created UUID:=gen_random_uuid();
BEGIN
 app:=public.oak_enrollment_student(false);
 IF p_operation IS NULL OR p_offer IS NULL OR p_version IS NULL OR p_version<1 OR p_frequency IS NULL
  OR p_frequency NOT IN(2,3) OR p_availability IS NULL OR p_availability NOT IN('weekday','weekend') THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::uuid; RETURN;
 END IF;
 digest:=encode(sha256(convert_to(jsonb_build_object('offer',p_offer,'version',p_version,'frequency',p_frequency,
  'availability',p_availability,'program',p_program)::text,'UTF8')),'hex');
 SELECT * INTO existing FROM public.enrollment_checkouts WHERE "operationId"=p_operation;
 IF existing.id IS NOT NULL THEN
  IF existing."userId"=app."userId" AND existing."payloadHash"=digest THEN
   RETURN QUERY SELECT 'OK'::text,existing.id;
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; END IF;
  RETURN;
 END IF;
 IF app.status<>'APPROVED' OR EXISTS(SELECT 1 FROM public.student_enrollments WHERE "userId"=app."userId")
  OR EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "userId"=app."userId" AND status='PENDING') THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 SELECT * INTO offer FROM public.training_offers WHERE id=p_offer FOR SHARE;
 IF offer.id IS NULL OR NOT offer.enabled OR offer.version<>p_version OR offer."studentType"<>app."studentType"
  OR (app."studentType"='NEW_WHITE_BELT' AND p_program IS NOT NULL)
  OR (app."studentType"='EXPERIENCED' AND (p_program IS NULL OR p_program NOT IN('kyorugi','poomsae','mixed'))) THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 BEGIN
  INSERT INTO public.enrollment_checkouts(id,"userId","applicationId","offerId","offerVersion","offerCode","studentType",
   "amountDueCentavos","includesUniform","paidSessions","bonusSessions","classMinutes",frequency,availability,program,
   "destinationSnapshot","operationId","payloadHash")
  VALUES(created,app."userId",app.id,offer.id,offer.version,offer.code,offer."studentType",offer."amountDueCentavos",
   offer."includesUniform",8,2,90,p_frequency,p_availability,p_program,p_destination,p_operation,digest);
 EXCEPTION WHEN unique_violation THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END;
 PERFORM public.oak_enrollment_audit('ENROLLMENT_CHECKOUT_CREATED',created,
  encode(sha256(convert_to(jsonb_build_object('operationId',p_operation,'offerVersion',p_version)::text,'UTF8')),'hex'));
 RETURN QUERY SELECT 'OK'::text,created;
END $fn$;

CREATE FUNCTION public.oak_enrollment_submit(p_operation UUID,p_checkout UUID,p_method TEXT,p_amount INTEGER,p_reference TEXT)
RETURNS TABLE(outcome TEXT,"recordId" UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app public.registration_applications; checkout public.enrollment_checkouts; existing public.enrollment_payments;
 canonical TEXT; digest TEXT; created UUID:=gen_random_uuid(); constraint_name TEXT;
BEGIN
 app:=public.oak_enrollment_student(false);
 IF p_operation IS NULL OR p_checkout IS NULL OR p_method IS NULL OR p_method NOT IN('gcash','qr_ph')
  OR p_amount IS NULL OR p_amount<1 OR p_reference IS NULL OR char_length(p_reference)>200 THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::uuid; RETURN;
 END IF;
 -- The API trims JS whitespace first; SQL also trims ordinary surrounding spaces.
 p_reference:=btrim(p_reference);
 IF char_length(p_reference) NOT BETWEEN 1 AND 100 OR p_reference COLLATE "C" !~'^[ -~]+$' THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::uuid; RETURN;
 END IF;
 canonical:=upper(p_reference COLLATE "C");
 digest:=encode(sha256(convert_to(jsonb_build_object('checkout',p_checkout,'method',p_method,'amount',p_amount,
  'reference',canonical)::text,'UTF8')),'hex');
 SELECT * INTO existing FROM public.enrollment_payments WHERE "operationId"=p_operation;
 IF existing.id IS NOT NULL THEN
  IF existing."userId"=app."userId" AND existing."payloadHash"=digest THEN
   RETURN QUERY SELECT 'OK'::text,existing.id;
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; END IF;
  RETURN;
 END IF;
 IF app.status<>'APPROVED' OR EXISTS(SELECT 1 FROM public.student_enrollments WHERE "userId"=app."userId") THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 SELECT * INTO checkout FROM public.enrollment_checkouts WHERE id=p_checkout AND "userId"=app."userId";
 IF checkout.id IS NULL OR checkout."applicationId"<>app.id THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 IF p_amount<>checkout."amountDueCentavos" THEN RETURN QUERY SELECT 'AMOUNT'::text,NULL::uuid; RETURN; END IF;
 IF EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "userId"=app."userId" AND status='PENDING') THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 BEGIN
  INSERT INTO public.enrollment_payments(id,"userId","checkoutId","amountSentCentavos",method,reference,"canonicalReference","operationId","payloadHash")
  VALUES(created,app."userId",checkout.id,p_amount,
   CASE WHEN p_method='gcash' THEN 'GCASH'::public."EnrollmentPaymentMethod" ELSE 'QR_PH'::public."EnrollmentPaymentMethod" END,
   p_reference,canonical,p_operation,digest);
 EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME;
  IF constraint_name='enrollment_payments_canonicalReference_key' THEN
   RETURN QUERY SELECT 'REFERENCE'::text,NULL::uuid;
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; END IF;
  RETURN;
 END;
 PERFORM public.oak_enrollment_audit('ENROLLMENT_PAYMENT_SUBMITTED',created,
  encode(sha256(convert_to(jsonb_build_object('operationId',p_operation,'checkoutId',checkout.id)::text,'UTF8')),'hex'));
 RETURN QUERY SELECT 'OK'::text,created;
END $fn$;

-- Every function has a fixed path and a non-login, non-bypass owner. Helpers remain
-- private; runtime can execute only the three reviewed session-checking entry points.
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
DO $secure$
DECLARE f RECORD; platform_role TEXT;
BEGIN
 FOR f IN SELECT p.oid::regprocedure AS signature,p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='public' AND p.proname IN('oak_enrollment_student','oak_enrollment_audit','oak_enrollment_offers','oak_enrollment_checkout','oak_enrollment_submit') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,oak_runtime',f.signature);
  FOREACH platform_role IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=platform_role) THEN
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f.signature,platform_role);
   END IF;
  END LOOP;
  EXECUTE format('ALTER FUNCTION %s OWNER TO oak_enrollment_owner',f.signature);
  IF f.proname IN('oak_enrollment_offers','oak_enrollment_checkout','oak_enrollment_submit') THEN
   EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO oak_runtime',f.signature);
  END IF;
 END LOOP;
END $secure$;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
