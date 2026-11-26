-- T011-T014: reviewed Admin decision, atomic first activation and Manila month validity.
-- Never change the two previously applied enrollment migrations.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
GRANT UPDATE(status,version,"updatedAt") ON public.registration_applications TO oak_enrollment_owner;
GRANT UPDATE(id) ON public.users TO oak_enrollment_owner;
CREATE POLICY enrollment_user_lock ON public.users FOR UPDATE TO oak_enrollment_owner USING(true) WITH CHECK(true);

-- Pure calendar calculation, also constrained independently by package_calendar_month.
-- PostgreSQL interval month addition clamps Jan31 to Feb28/29, preserving local time.
CREATE FUNCTION public.oak_package_month_end(p_start TIMESTAMPTZ) RETURNS TIMESTAMPTZ
LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path=pg_catalog,pg_temp
AS $fn$ SELECT ((p_start AT TIME ZONE 'Asia/Manila')+INTERVAL '1 month') AT TIME ZONE 'Asia/Manila' $fn$;

-- Private audit helper: same approved millisecond UTC hash as oak_guard_audit_insert.
CREATE FUNCTION public.oak_payment_audit(p_target UUID,p_hash TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); head TEXT; recorded TIMESTAMPTZ(3); digest TEXT;
BEGIN
 IF actor IS NULL OR p_target IS NULL OR p_hash IS NULL OR p_hash!~'^[0-9a-f]{64}$' THEN
  RAISE EXCEPTION 'Invalid audit event' USING ERRCODE='22023';
 END IF;
 head:=public.oak_audit_head(); recorded:=clock_timestamp();
 digest:=encode(sha256(convert_to(head||to_char(recorded AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||
  actor::text||'ENROLLMENT_PAYMENT_DECIDED'||'Enrollment'||p_target::text||p_hash,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
 VALUES(gen_random_uuid(),recorded,actor,'ENROLLMENT_PAYMENT_DECIDED','Enrollment',p_target::text,p_hash,head,digest);
END $fn$;

CREATE FUNCTION public.oak_payment_decide(p_payment UUID,p_operation UUID,p_version INTEGER,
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
  UPDATE public.registration_applications SET status='ENROLLED',version=version+1,"updatedAt"=decided WHERE id=app.id;
 END IF;
 INSERT INTO public.payment_outcomes(id,"paymentId","userId",status,"createdAt") VALUES(gen_random_uuid(),payment.id,target,
  CASE WHEN p_decision='CONFIRM' THEN 'CONFIRMED'::public."EnrollmentPaymentStatus" ELSE 'REJECTED'::public."EnrollmentPaymentStatus" END,decided);
 -- Any outcome/audit failure aborts the whole transaction, including the grant.
 PERFORM public.oak_payment_audit(payment.id,digest);
 RETURN QUERY SELECT 'OK'::text,payment.id;
END $fn$;

-- Grant while still owned by the deployment login, before ownership transfer.
-- Source: earlier managed deployment 42501 on post-transfer EXECUTE grants.
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
DO $secure$
DECLARE f RECORD; platform_role TEXT;
BEGIN
 FOR f IN SELECT p.oid::regprocedure AS signature,p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='public' AND p.proname IN('oak_package_month_end','oak_payment_audit','oak_payment_decide') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,oak_runtime',f.signature);
  FOREACH platform_role IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=platform_role) THEN
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f.signature,platform_role);
   END IF;
  END LOOP;
  IF f.proname IN('oak_package_month_end','oak_payment_decide') THEN
   EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO oak_runtime',f.signature);
  END IF;
  EXECUTE format('ALTER FUNCTION %s OWNER TO oak_enrollment_owner',f.signature);
 END LOOP;
END $secure$;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
