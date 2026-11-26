BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;

-- Preserve original-operation replay before checking the cutoff. The existing
-- oak_enrollment_student call serializes first-enrollment requests per Student.
CREATE OR REPLACE FUNCTION public.oak_enrollment_checkout(p_operation UUID,p_offer UUID,p_version INTEGER,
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
  IF existing.purpose='FIRST' AND existing."userId"=app."userId" AND existing."payloadHash"=digest THEN
   RETURN QUERY SELECT 'OK'::text,existing.id;
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; END IF;
  RETURN;
 END IF;
 IF current_setting('oak.enrollment_cutoff', true) = 'on'
  AND app.status = 'APPROVED' AND app."approvedAt" IS NOT NULL
  AND clock_timestamp()::timestamptz(3) > app."approvedAt" + interval '168 hours' THEN
  RETURN QUERY SELECT 'DEADLINE'::text,NULL::uuid; RETURN;
 END IF;
 IF app.status<>'APPROVED' OR EXISTS(SELECT 1 FROM public.student_enrollments WHERE "userId"=app."userId")
  OR EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "userId"=app."userId" AND status='PENDING') THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 SELECT * INTO offer FROM public.training_offers WHERE id=p_offer FOR SHARE;
 IF offer.id IS NULL OR offer.purpose<>'FIRST' OR NOT offer.enabled OR offer.version<>p_version OR offer."studentType"<>app."studentType"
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

CREATE OR REPLACE FUNCTION public.oak_enrollment_submit(p_operation UUID,p_checkout UUID,p_method TEXT,p_amount INTEGER,p_reference TEXT)
RETURNS TABLE(outcome TEXT,"recordId" UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app public.registration_applications; checkout public.enrollment_checkouts; existing public.enrollment_payments;
 canonical TEXT; digest TEXT; created UUID:=gen_random_uuid(); constraint_name TEXT;
 submitted_at timestamptz(3);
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
  IF existing.purpose='FIRST' AND existing."userId"=app."userId" AND existing."payloadHash"=digest THEN
   RETURN QUERY SELECT 'OK'::text,existing.id;
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; END IF;
  RETURN;
 END IF;
 IF app.status<>'APPROVED' OR EXISTS(SELECT 1 FROM public.student_enrollments WHERE "userId"=app."userId") THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 SELECT * INTO checkout FROM public.enrollment_checkouts WHERE id=p_checkout AND "userId"=app."userId";
 IF checkout.id IS NULL OR checkout.purpose<>'FIRST' OR checkout."applicationId"<>app.id THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 IF p_amount<>checkout."amountDueCentavos" THEN RETURN QUERY SELECT 'AMOUNT'::text,NULL::uuid; RETURN; END IF;
 IF EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "userId"=app."userId" AND status='PENDING') THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 submitted_at := clock_timestamp();
 IF current_setting('oak.enrollment_cutoff', true) = 'on' AND app."approvedAt" IS NOT NULL
  AND submitted_at > app."approvedAt" + interval '168 hours' THEN
  RETURN QUERY SELECT 'DEADLINE'::text,NULL::uuid; RETURN;
 END IF;
 BEGIN
  INSERT INTO public.enrollment_payments(id,"userId","checkoutId","amountSentCentavos",method,reference,"canonicalReference","operationId","payloadHash","createdAt")
  VALUES(created,app."userId",checkout.id,p_amount,
   CASE WHEN p_method='gcash' THEN 'GCASH'::public."EnrollmentPaymentMethod" ELSE 'QR_PH'::public."EnrollmentPaymentMethod" END,
   p_reference,canonical,p_operation,digest,submitted_at);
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

RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
