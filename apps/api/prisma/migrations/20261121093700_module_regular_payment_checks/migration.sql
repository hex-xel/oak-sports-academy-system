BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_regular_quote_current(p_checkout uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE frozen public.module_regular_quote_sources; current_source jsonb;
BEGIN
 SELECT * INTO frozen FROM public.module_regular_quote_sources WHERE "checkoutId"=p_checkout;
 IF NOT FOUND THEN RETURN true; END IF;
 current_source:=public.oak_module_regular_transition_source(frozen."studentId");
 RETURN coalesce(current_source->>'attemptId'=frozen."attemptId"::text
  AND current_source->>'choiceOperationId'=frozen."choiceOperationId"::text
  AND (current_source->>'choiceVersion')::integer=frozen."choiceVersion",false);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_regular_quote_current(uuid) FROM PUBLIC,oak_runtime;

CREATE OR REPLACE FUNCTION public.oak_renewal_receipt_current(p_checkout UUID) RETURNS BOOLEAN
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE q public.renewal_checkout_context; current_state JSONB;
BEGIN
 SELECT * INTO q FROM public.renewal_checkout_context WHERE "checkoutId"=p_checkout AND "userId"=public.oak_current_user_id();
 IF q."checkoutId" IS NULL THEN RETURN false; END IF;
 current_state:=public.oak_renewal_state();
 RETURN coalesce(current_state->'currentPackage'->>'id'=q."predecessorId"::text
  AND (current_state->>'currentPackageVersion')::integer=q."currentPackageVersion"
  AND (current_state->>'progressVersion')::integer=q."progressVersion"
  AND public.oak_module_regular_quote_current(p_checkout) AND (current_state->'eligibility'->>'eligible')::boolean AND NOT (current_state->>'hasPendingPayment')::boolean,false);
END $fn$;
CREATE OR REPLACE FUNCTION public.oak_renewal_decision_preview(p_payment UUID) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); p public.enrollment_payments; q public.renewal_checkout_context; ptr public.enrollment_current_package; g public.package_entitlements; credits INTEGER; can_confirm BOOLEAN; details JSONB;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 SELECT * INTO p FROM public.enrollment_payments WHERE id=p_payment AND purpose='RENEWAL';
 IF p.id IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||p."userId"::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 credits:=public.oak_renewal_credit_count(p."userId");
 SELECT * INTO p FROM public.enrollment_payments WHERE id=p_payment;
 SELECT * INTO q FROM public.renewal_checkout_context WHERE "checkoutId"=p."checkoutId";
 SELECT * INTO ptr FROM public.enrollment_current_package WHERE "enrollmentId"=q."enrollmentId" AND "userId"=p."userId";
 SELECT * INTO g FROM public.package_entitlements WHERE id=ptr."entitlementId";
 details:=public.oak_renewal_admin_payment(p.id);
 can_confirm:=public.oak_module_regular_quote_current(p."checkoutId") AND p.status='PENDING' AND ptr."entitlementId"=q."predecessorId" AND ptr.version=q."currentPackageVersion" AND (g."endsAt"<=clock_timestamp() OR g."usedSessions"=g."totalSessions")
  AND EXISTS(SELECT 1 FROM public.student_enrollments e JOIN public.registration_applications app ON app.id=e."applicationId" AND app."userId"=e."userId" WHERE e.id=q."enrollmentId" AND e."userId"=p."userId" AND app.stage='SUBMITTED' AND app.status IN('APPROVED','ENROLLED'))
  AND EXISTS(SELECT 1 FROM public.users WHERE id=p."userId" AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL)
  AND EXISTS(SELECT 1 FROM public.payment_receipts WHERE "paymentId"=p.id AND state='READY' AND NOT "cleanupPending");
 RETURN jsonb_build_object('outcome','OK','preview',details||jsonb_build_object('currentPackageId',ptr."entitlementId",'currentPackageVersion',ptr.version,'availableMedicalCredits',credits,'projectedTotalSessions',10+credits,'canConfirm',coalesce(can_confirm,false)));
END $fn$;
CREATE OR REPLACE FUNCTION public.oak_renewal_decide(p_payment UUID,p_operation UUID,p_version INTEGER,p_decision TEXT,p_confirmed BOOLEAN,p_reason TEXT) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); p public.enrollment_payments; c public.enrollment_checkouts; q public.renewal_checkout_context; ptr public.enrollment_current_package; g public.package_entitlements;
 target UUID; digest TEXT; saved TIMESTAMPTZ(3); audited TIMESTAMPTZ(3); credits INTEGER; activation_id UUID:=gen_random_uuid(); successor UUID:=gen_random_uuid(); batch UUID:=gen_random_uuid(); result JSONB; package JSONB; summary JSONB; head TEXT; audit_hash TEXT;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_payment IS NULL OR p_operation IS NULL OR p_version IS NULL OR p_version<1 OR p_confirmed IS DISTINCT FROM true OR p_decision IS NULL OR p_decision NOT IN('CONFIRM','REJECT')
  OR (p_decision='CONFIRM' AND p_reason IS NOT NULL) OR (p_decision='REJECT' AND (p_reason IS NULL OR char_length(p_reason)>300 OR char_length(btrim(p_reason))<1 OR p_reason<>btrim(p_reason) OR p_reason~'^[[:space:]]*$')) THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 SELECT "userId" INTO target FROM public.enrollment_payments WHERE id=p_payment AND purpose='RENEWAL';
 IF target IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||target::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.payment.operation:'||p_operation::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT * INTO p FROM public.enrollment_payments WHERE id=p_payment FOR UPDATE;
 digest:=encode(sha256(convert_to(jsonb_build_object('actor',actor,'payment',p_payment,'version',p_version,'decision',p_decision,'confirmed',true,'reason',p_reason)::text,'UTF8')),'hex');
 IF p."decisionOperationId"=p_operation AND p."decidedBy"=actor AND p."decisionHash"=digest THEN RETURN jsonb_build_object('outcome','OK','receipt',public.oak_renewal_decision_receipt(p.id)); END IF;
 IF p_decision='CONFIRM' AND NOT public.oak_module_regular_quote_current(p."checkoutId") THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 IF p.status<>'PENDING' OR p.version<>p_version OR EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "decisionOperationId"=p_operation) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 SELECT * INTO c FROM public.enrollment_checkouts WHERE id=p."checkoutId" AND purpose='RENEWAL';
 SELECT * INTO q FROM public.renewal_checkout_context WHERE "checkoutId"=c.id AND "userId"=target;
 IF q."checkoutId" IS NULL OR NOT EXISTS(SELECT 1 FROM public.payment_receipts WHERE "paymentId"=p.id AND "userId"=target AND "checkoutId"=c.id AND state='READY' AND NOT "cleanupPending") THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 IF p_decision='CONFIRM' THEN
  IF NOT EXISTS(SELECT 1 FROM public.student_enrollments e JOIN public.registration_applications app ON app.id=e."applicationId" AND app."userId"=e."userId" WHERE e.id=q."enrollmentId" AND e."userId"=target AND app.stage='SUBMITTED' AND app.status IN('APPROVED','ENROLLED')) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  PERFORM 1 FROM public.users WHERE id=target AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  credits:=public.oak_renewal_credit_count(target);
  SELECT * INTO ptr FROM public.enrollment_current_package WHERE "enrollmentId"=q."enrollmentId" AND "userId"=target FOR UPDATE;
  SELECT * INTO g FROM public.package_entitlements WHERE id=ptr."entitlementId";
  IF ptr."entitlementId" IS DISTINCT FROM q."predecessorId" OR ptr.version<>q."currentPackageVersion" OR ptr."cycleNumber"<>q."predecessorCycle" OR ptr."cycleNumber">=2147483646 OR NOT(g."endsAt"<=clock_timestamp() OR g."usedSessions"=g."totalSessions") OR p."amountSentCentavos"<>c."amountDueCentavos" THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 END IF;
 saved:=clock_timestamp();
 UPDATE public.enrollment_payments SET status=CASE p_decision WHEN 'CONFIRM' THEN 'CONFIRMED'::public."EnrollmentPaymentStatus" ELSE 'REJECTED'::public."EnrollmentPaymentStatus" END,version=2,"decisionOperationId"=p_operation,"decisionHash"=digest,"decidedBy"=actor,"decidedAt"=saved,reason=p_reason WHERE id=p.id;
 summary:=public.oak_renewal_admin_payment(p.id);
 IF p_decision='CONFIRM' THEN
  package:=jsonb_build_object('id',successor,'enrollmentId',q."enrollmentId",'cycle',ptr."cycleNumber"+1,'kind','RENEWAL','module',q.module,'program',c.program,'frequency',c.frequency,'availability',c.availability,'baseSessions',10,'redeemedMedicalSessions',credits,'totalSessions',10+credits,'usedSessions',0,'remainingSessions',10+credits,'reservedSessions',0,'startsAt',to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'endsAt',to_char(public.oak_package_month_end(saved) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'timezone','Asia/Manila');
  result:=jsonb_build_object('operationId',p_operation,'decision','CONFIRM','payment',summary->'payment','activation',jsonb_build_object('id',activation_id,'operationId',p_operation,'paymentId',p.id,'predecessorPackageId',g.id,'package',package,'confirmedAt',package->'startsAt'));
  INSERT INTO public.package_entitlements(id,"enrollmentId","userId",kind,"cycleNumber","redeemedSessions","totalSessions","startsAt","endsAt") VALUES(successor,q."enrollmentId",target,'RENEWAL',ptr."cycleNumber"+1,credits,10+credits,saved,public.oak_package_month_end(saved));
  INSERT INTO public.renewal_activations(id,"paymentId","checkoutId","userId","enrollmentId","predecessorId","successorId","predecessorCycle","cycleNumber",module,"progressVersion","redeemedSessions","redemptionBatchId","operationId","actorId","requestHash",receipt,"confirmedAt") VALUES(activation_id,p.id,c.id,target,q."enrollmentId",g.id,successor,g."cycleNumber",ptr."cycleNumber"+1,q.module,q."progressVersion",credits,batch,p_operation,actor,digest,result,saved);
  PERFORM public.oak_renewal_redeem(activation_id);
  UPDATE public.enrollment_current_package SET "entitlementId"=successor,"cycleNumber"="cycleNumber"+1,version=version+1,"updatedAt"=saved WHERE "enrollmentId"=q."enrollmentId";
 ELSE result:=jsonb_build_object('operationId',p_operation,'decision','REJECT','payment',summary->'payment','activation',NULL);
 END IF;
 INSERT INTO public.payment_outcomes(id,"paymentId","userId",status,"createdAt") VALUES(gen_random_uuid(),p.id,target,CASE p_decision WHEN 'CONFIRM' THEN 'CONFIRMED'::public."EnrollmentPaymentStatus" ELSE 'REJECTED'::public."EnrollmentPaymentStatus" END,saved);
 head:=public.oak_audit_head();audited:=clock_timestamp();audit_hash:=encode(sha256(convert_to(head||to_char(audited AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||actor::text||'RENEWAL_PAYMENT_DECIDED'||'RenewalPayment'||p.id::text||digest,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash") VALUES(gen_random_uuid(),audited,actor,'RENEWAL_PAYMENT_DECIDED','RenewalPayment',p.id::text,digest,head,audit_hash);
 RETURN jsonb_build_object('outcome','OK','receipt',result);
END $fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
