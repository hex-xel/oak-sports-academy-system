-- T021: initial award is an immutable first-payment event, not an evaluation promotion.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
CREATE TABLE public.initial_white_belt_awards (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), "userId" UUID NOT NULL UNIQUE,
 "enrollmentId" UUID NOT NULL UNIQUE, "paymentId" UUID NOT NULL UNIQUE,
 "actorId" UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 "awardedAt" TIMESTAMPTZ(3) NOT NULL,
 CONSTRAINT white_belt_enrollment_owner FOREIGN KEY("enrollmentId","userId") REFERENCES public.student_enrollments(id,"userId") ON DELETE RESTRICT,
 CONSTRAINT white_belt_payment_owner FOREIGN KEY("paymentId","userId") REFERENCES public.enrollment_payments(id,"userId") ON DELETE RESTRICT
);
ALTER TABLE public.initial_white_belt_awards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.initial_white_belt_awards FROM PUBLIC,oak_runtime,oak_enrollment_owner;
GRANT SELECT,INSERT ON public.initial_white_belt_awards TO oak_enrollment_owner;
CREATE POLICY white_belt_internal ON public.initial_white_belt_awards TO oak_enrollment_owner USING(true) WITH CHECK(true);
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;

CREATE OR REPLACE FUNCTION public.oak_payment_decide(p_payment UUID,p_operation UUID,p_version INTEGER,
 p_decision TEXT,p_confirmed BOOLEAN,p_reason TEXT)
RETURNS TABLE(outcome TEXT,"recordId" UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); payment public.enrollment_payments;
 checkout public.enrollment_checkouts; app public.registration_applications;
 digest TEXT; enrollment_id UUID:=gen_random_uuid(); decided TIMESTAMPTZ(3); target UUID;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 PERFORM 1 FROM public.users WHERE id=actor AND role='ADMIN' FOR SHARE;
 IF NOT FOUND THEN
  RAISE EXCEPTION 'Admin required' USING ERRCODE='42501';
 END IF;
 IF p_payment IS NULL OR p_operation IS NULL OR p_version IS NULL OR p_version<1 OR
  p_decision IS NULL OR p_decision NOT IN('CONFIRM','REJECT') OR p_confirmed IS DISTINCT FROM true OR
  (p_reason IS NOT NULL AND (p_reason<>btrim(p_reason) OR char_length(p_reason) NOT BETWEEN 1 AND 300)) THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::uuid; RETURN;
 END IF;
 -- Global decision UUID first; Student lock then application then payment then audit
 -- matches checkout/submission ordering and serializes decisions with new claims.
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.payment.operation:'||p_operation::text,0));
 SELECT "userId" INTO target FROM public.enrollment_payments WHERE id=p_payment;
 IF target IS NULL THEN RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::uuid; RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.enrollment:'||target::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN
  RAISE EXCEPTION 'Session required' USING ERRCODE='28000';
 END IF;
 SELECT c.* INTO checkout FROM public.enrollment_checkouts c JOIN public.enrollment_payments p ON p."checkoutId"=c.id WHERE p.id=p_payment;
 SELECT * INTO app FROM public.registration_applications WHERE id=checkout."applicationId" FOR UPDATE;
 SELECT * INTO payment FROM public.enrollment_payments WHERE id=p_payment FOR UPDATE;
 IF payment.purpose<>'FIRST' THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN; END IF;
 digest:=encode(sha256(convert_to(jsonb_build_object('actor',actor,'payment',p_payment,'version',p_version,
  'decision',p_decision,'reason',p_reason)::text,'UTF8')),'hex');
 IF payment."decisionOperationId"=p_operation AND payment."decisionHash"=digest AND payment."decidedBy"=actor THEN
  RETURN QUERY SELECT 'OK'::text,payment.id; RETURN;
 END IF;
 IF payment.status<>'PENDING' OR payment.version<>p_version OR
  EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "decisionOperationId"=p_operation) OR
  app.id IS NULL OR app."userId"<>target OR app.stage<>'SUBMITTED' OR app.status<>'APPROVED' THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 IF p_decision='CONFIRM' THEN
  -- Lock the current Student eligibility so suspension cannot race the activation.
  PERFORM 1 FROM public.users WHERE id=target AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL FOR SHARE;
  IF NOT FOUND OR EXISTS(SELECT 1 FROM public.student_enrollments WHERE "userId"=target) OR
   checkout."amountDueCentavos"<>payment."amountSentCentavos" OR checkout."studentType"<>app."studentType" THEN
   RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
  END IF;
 END IF;
 decided:=clock_timestamp();
 UPDATE public.enrollment_payments SET status=CASE WHEN p_decision='CONFIRM' THEN 'CONFIRMED'::public."EnrollmentPaymentStatus"
  ELSE 'REJECTED'::public."EnrollmentPaymentStatus" END,version=version+1,"decisionOperationId"=p_operation,
  "decisionHash"=digest,"decidedBy"=actor,"decidedAt"=decided,reason=p_reason WHERE id=payment.id;
 IF p_decision='CONFIRM' THEN
  INSERT INTO public.student_enrollments(id,"userId","applicationId","paymentId","createdAt")
   VALUES(enrollment_id,target,app.id,payment.id,decided);
  INSERT INTO public.package_entitlements(id,"enrollmentId","userId","startsAt","endsAt","totalSessions","usedSessions")
   VALUES(gen_random_uuid(),enrollment_id,target,decided,public.oak_package_month_end(decided),10,0);
  -- This event supplies both immutable belt history and the later own-notification projection.
  -- Existing Yellow Belt history wins; no historical payment scan/backfill is performed.
  IF checkout."studentType"='NEW_WHITE_BELT' AND checkout."offerCode"='MODULE_1_GROUP'
    AND NOT EXISTS(SELECT 1 FROM public.yellow_belt_promotions WHERE "userId"=target) THEN
   INSERT INTO public.initial_white_belt_awards("userId","enrollmentId","paymentId","actorId","awardedAt")
    VALUES(target,enrollment_id,payment.id,actor,decided);
  END IF;
  UPDATE public.registration_applications SET status='ENROLLED',version=version+1,"updatedAt"=decided WHERE id=app.id;
 END IF;
 INSERT INTO public.payment_outcomes(id,"paymentId","userId",status,"createdAt") VALUES(gen_random_uuid(),payment.id,target,
  CASE WHEN p_decision='CONFIRM' THEN 'CONFIRMED'::public."EnrollmentPaymentStatus" ELSE 'REJECTED'::public."EnrollmentPaymentStatus" END,decided);
 -- Any outcome/audit failure aborts the whole transaction, including the grant.
 PERFORM public.oak_payment_audit(payment.id,digest);
 RETURN QUERY SELECT 'OK'::text,payment.id;
END $fn$;

CREATE FUNCTION public.oak_belt_record(p_student UUID) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); target UUID:=coalesce(p_student,actor);
 award public.initial_white_belt_awards; promotion public.yellow_belt_promotions;
BEGIN
 IF actor IS NULL OR NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND status='ACTIVE'
  AND (role='ADMIN' OR (role='STUDENT' AND target=actor))) THEN
  RAISE EXCEPTION 'Authorized session required' USING ERRCODE='42501'; END IF;
 SELECT a.* INTO award FROM public.initial_white_belt_awards a WHERE a."userId"=target;
 SELECT p.* INTO promotion FROM public.yellow_belt_promotions p WHERE p."userId"=target;
 RETURN jsonb_build_object('studentId',target,
  'currentBelt',CASE WHEN promotion.id IS NOT NULL THEN 'Yellow Belt' WHEN award.id IS NOT NULL THEN 'White Belt' END,
  'initialWhiteBelt',CASE WHEN award.id IS NOT NULL THEN jsonb_build_object('id',award.id,'awardedAt',award."awardedAt") END,
  'promotion',CASE WHEN promotion.id IS NOT NULL THEN jsonb_build_object('id',promotion.id,'toBelt','Yellow Belt','promotedAt',promotion."promotedAt") END);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_belt_record(UUID) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_belt_record(UUID) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE principal TEXT; BEGIN
 FOREACH principal IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=principal) THEN
   EXECUTE format('REVOKE ALL ON public.initial_white_belt_awards FROM %I',principal);
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_belt_record(UUID) FROM %I',principal);
  END IF;
 END LOOP;
END $acl$;
COMMIT;
