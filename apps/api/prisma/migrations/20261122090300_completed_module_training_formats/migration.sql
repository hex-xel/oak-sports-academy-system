-- Completed modules unlock both paid formats; renewal/payment gates remain.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
CREATE OR REPLACE FUNCTION public.oak_guard_enrollment_records() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE offer public.training_offers%ROWTYPE; payment public.enrollment_payments%ROWTYPE;
 app public.registration_applications%ROWTYPE; checkout public.enrollment_checkouts%ROWTYPE;
BEGIN
 IF TG_OP='UPDATE' THEN
  IF TG_TABLE_NAME='enrollment_payments' THEN
   IF OLD.status<>'PENDING' OR NEW.status NOT IN('CONFIRMED','REJECTED') OR
    (to_jsonb(NEW)-ARRAY['status','version','decisionOperationId','decisionHash','decidedBy','decidedAt','reason'])
     IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','version','decisionOperationId','decisionHash','decidedBy','decidedAt','reason']) THEN
    RAISE EXCEPTION 'Immutable payment or terminal decision' USING ERRCODE='23514';
   END IF;
   IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=NEW."decidedBy" AND u.role='ADMIN'
    AND u.status='ACTIVE' AND u."emailVerifiedAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'Eligible decision actor required' USING ERRCODE='23514';
   END IF;
  ELSIF TG_TABLE_NAME='training_offers' THEN
   IF NEW.version<>OLD.version+1 OR
    (to_jsonb(NEW)-ARRAY['amountDueCentavos','version','enabled','updatedAt']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['amountDueCentavos','version','enabled','updatedAt']) THEN
    RAISE EXCEPTION 'Invalid offer revision' USING ERRCODE='23514';
   END IF;
  ELSE RAISE EXCEPTION 'Immutable enrollment snapshot' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
 END IF;
 IF TG_TABLE_NAME='enrollment_checkouts' THEN
  SELECT * INTO offer FROM public.training_offers WHERE id=NEW."offerId" FOR SHARE;
  SELECT * INTO app FROM public.registration_applications WHERE id=NEW."applicationId";
  IF offer.id IS NULL OR app.id IS NULL OR NOT offer.enabled OR app.stage<>'SUBMITTED' OR
   (NEW.purpose='FIRST' AND app.status<>'APPROVED') OR
   (NEW.purpose='RENEWAL' AND (app.status NOT IN('APPROVED','ENROLLED') OR NOT EXISTS(SELECT 1 FROM public.student_enrollments e WHERE e."applicationId"=app.id AND e."userId"=NEW."userId"))) OR NEW.purpose<>offer.purpose
   OR app."userId"<>NEW."userId" OR (app."studentType"<>offer."studentType" AND NOT (
    NEW.purpose='RENEWAL' AND app."studentType"='NEW_WHITE_BELT' AND offer."studentType"='EXPERIENCED'
    AND (offer.code='EXPERIENCED_GROUP_RENEWAL' OR (offer.code='EXPERIENCED_ELITE_RENEWAL' AND public.oak_module_regular_transition_source(NEW."userId")->>'result'='Passed')) AND public.oak_module_regular_transition_source(NEW."userId") IS NOT NULL))
   OR ROW(NEW."offerVersion",NEW."offerCode",NEW."studentType",NEW."amountDueCentavos",NEW."includesUniform",NEW."paidSessions",NEW."bonusSessions",NEW."classMinutes")
    IS DISTINCT FROM ROW(offer.version,offer.code,offer."studentType",offer."amountDueCentavos",offer."includesUniform",offer."paidSessions",offer."bonusSessions",offer."classMinutes") THEN
   RAISE EXCEPTION 'Invalid checkout snapshot' USING ERRCODE='23514';
  END IF;
 ELSIF TG_TABLE_NAME='enrollment_payments' THEN
  IF NEW.status<>'PENDING' THEN RAISE EXCEPTION 'New payment must be pending' USING ERRCODE='23514'; END IF;
 ELSIF TG_TABLE_NAME='student_enrollments' THEN
  SELECT * INTO payment FROM public.enrollment_payments WHERE id=NEW."paymentId" FOR SHARE;
  SELECT * INTO checkout FROM public.enrollment_checkouts WHERE id=payment."checkoutId";
  IF payment.id IS NULL OR payment.status<>'CONFIRMED' OR payment.purpose<>'FIRST' OR checkout."applicationId" IS DISTINCT FROM NEW."applicationId" THEN
   RAISE EXCEPTION 'Confirmed matching payment required' USING ERRCODE='23514';
  END IF;
 ELSIF TG_TABLE_NAME='package_entitlements' THEN
  SELECT p.* INTO payment FROM public.student_enrollments e
   JOIN public.enrollment_payments p ON p.id=e."paymentId" WHERE e.id=NEW."enrollmentId";
  IF NEW.kind='FIRST' AND (payment.id IS NULL OR payment.status<>'CONFIRMED' OR payment.purpose<>'FIRST' OR payment."decidedAt" IS DISTINCT FROM NEW."startsAt") THEN
   RAISE EXCEPTION 'Grant must start at payment confirmation' USING ERRCODE='23514';
  END IF;
 ELSIF TG_TABLE_NAME='payment_outcomes' THEN
  SELECT * INTO payment FROM public.enrollment_payments WHERE id=NEW."paymentId" FOR SHARE;
  IF payment.id IS NULL OR payment.status IS DISTINCT FROM NEW.status THEN
   RAISE EXCEPTION 'Matching terminal payment required' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $fn$;
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE OR REPLACE FUNCTION public.oak_renewal_state() RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); paid JSONB; counts JSONB; summary JSONB; pkg JSONB; modules JSONB:='[]';
 ptr public.enrollment_current_package; e public.student_enrollments; g public.package_entitlements; checked TIMESTAMPTZ(3):=clock_timestamp();
 repeat_one BOOLEAN:=false; transition BOOLEAN:=false; progress BIGINT:=1; selected_code TEXT; offers JSONB:='[]'; expired BOOLEAN; exhausted BOOLEAN; reason TEXT:='NoPackage';
BEGIN
 paid:=public.oak_current_paid_package();
 SELECT * INTO e FROM public.student_enrollments WHERE "userId"=actor;
 IF e.id IS NOT NULL THEN
  SELECT 1+count(*) INTO progress FROM public.module_progress_revisions WHERE "enrollmentId"=e.id AND "userId"=actor;
  IF progress>2147483647 THEN RAISE EXCEPTION 'Invalid progression version' USING ERRCODE='23514'; END IF;
  IF paid->>'studentType'='NEW_WHITE_BELT' THEN
   summary:=public.oak_module_summary(actor);
   SELECT coalesce(jsonb_agg(jsonb_build_object('module',v->'module','version',v->'version','state',v->'state','completedAt',v->'completedAt') ORDER BY (v->>'module')::integer),'[]')
    INTO modules FROM jsonb_array_elements(summary->'modules') v;
  END IF;
 END IF;
 counts:=public.oak_renewal_preview_counts();
 IF paid IS NOT NULL THEN
  SELECT * INTO ptr FROM public.enrollment_current_package WHERE "enrollmentId"=e.id AND "userId"=actor;
  SELECT * INTO g FROM public.package_entitlements WHERE id=ptr."entitlementId" AND "userId"=actor;
  IF g.id IS NULL OR g.id<>(paid->>'id')::uuid OR counts->>'packageId' IS DISTINCT FROM g.id::text THEN RAISE EXCEPTION 'Invalid current source' USING ERRCODE='23514'; END IF;
  pkg:=jsonb_build_object('id',g.id,'enrollmentId',e.id,'cycle',g."cycleNumber",'kind',g.kind,
   'module',CASE WHEN paid->>'offerCode' IN('MODULE_1_GROUP','MODULE_1_GROUP_RENEWAL') THEN 1 WHEN paid->>'offerCode'='MODULE_2_GROUP_RENEWAL' THEN 2 ELSE NULL END,
   'program',paid->'program','frequency',paid->'frequency','availability',paid->'availability','baseSessions',10,'redeemedMedicalSessions',g."redeemedSessions",
   'totalSessions',g."totalSessions",'usedSessions',g."usedSessions",'remainingSessions',g."totalSessions"-g."usedSessions",'reservedSessions',counts->'reservedSessions',
   'startsAt',paid->'startsAt','endsAt',paid->'endsAt','timezone','Asia/Manila');
  expired:=checked>=g."endsAt"; exhausted:=g."usedSessions"=g."totalSessions";
  reason:=CASE WHEN expired AND exhausted THEN 'ExpiredAndExhausted' WHEN expired THEN 'Expired' WHEN exhausted THEN 'Exhausted' ELSE 'TooEarly' END;
  transition:=paid->>'studentType'='NEW_WHITE_BELT' AND public.oak_module_regular_transition_source(actor) IS NOT NULL;
  repeat_one:=paid->>'studentType'='NEW_WHITE_BELT' AND public.oak_module_1_repeat_renewal(actor);
  selected_code:=CASE WHEN transition OR paid->>'studentType'='EXPERIENCED' THEN 'EXPERIENCED_GROUP_RENEWAL'
   WHEN repeat_one THEN 'MODULE_1_GROUP_RENEWAL' WHEN EXISTS(SELECT 1 FROM public.module_progress WHERE "enrollmentId"=e.id AND module=1 AND state='COMPLETED') THEN 'MODULE_2_GROUP_RENEWAL' ELSE 'MODULE_1_GROUP_RENEWAL' END;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',o.id,'version',o.version,'code',o.code,'amountDueCentavos',o."amountDueCentavos",'currency','PHP',
   'includesUniform',false,'paidSessions',8,'bonusSessions',2,'enabled',o.enabled) ORDER BY CASE WHEN o.code='EXPERIENCED_ELITE_RENEWAL' THEN 1 ELSE 0 END,o.code),'[]') INTO offers FROM public.training_offers o WHERE o.purpose='RENEWAL' AND (o.code=selected_code OR (o.code='EXPERIENCED_ELITE_RENEWAL' AND (paid->>'studentType'='EXPERIENCED' OR (transition AND public.oak_module_regular_transition_source(actor)->>'result'='Passed')))) AND o.enabled;
 END IF;
 RETURN jsonb_build_object('studentId',actor,'retrievedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'currentPackage',pkg,'currentPackageVersion',ptr.version,'progressVersion',progress,'modules',modules,
  'eligibility',jsonb_build_object('eligible',coalesce(expired OR exhausted,false),'reason',reason),
  'hasPendingPayment',EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "userId"=actor AND status='PENDING'),
  'repeatModule1Available',coalesce(repeat_one,false),'regularTransitionAvailable',coalesce(transition,false),'availableMedicalCredits',counts->'availableMedicalCredits','offers',offers);
END $fn$;
CREATE OR REPLACE FUNCTION public.oak_module_regular_quote_bind(p_checkout uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); target uuid; evidence jsonb; existing public.module_regular_quote_sources;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||actor::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT * INTO existing FROM public.module_regular_quote_sources WHERE "checkoutId"=p_checkout;
 IF FOUND THEN RETURN existing."studentId"=actor; END IF;
 evidence:=public.oak_module_regular_transition_source(actor);
 IF evidence IS NULL THEN RETURN false; END IF;
 SELECT q."userId" INTO target FROM public.renewal_checkout_context q
 JOIN public.enrollment_checkouts c ON c.id=q."checkoutId" AND c."userId"=q."userId"
 JOIN public.enrollment_current_package ptr ON ptr."enrollmentId"=q."enrollmentId" AND ptr."userId"=q."userId"
 WHERE q."checkoutId"=p_checkout AND q."userId"=actor AND q."enrollmentId"=(evidence->>'enrollmentId')::uuid
  AND q.module IS NULL AND c.purpose='RENEWAL' AND (c."offerCode"='EXPERIENCED_GROUP_RENEWAL' OR (c."offerCode"='EXPERIENCED_ELITE_RENEWAL' AND evidence->>'result'='Passed')) AND c."studentType"='EXPERIENCED'
  AND ptr."entitlementId"=q."predecessorId" AND ptr.version=q."currentPackageVersion";
 IF target IS NULL THEN RETURN false; END IF;
 INSERT INTO public.module_regular_quote_sources("checkoutId","studentId","attemptId","choiceOperationId","choiceVersion")
 VALUES(p_checkout,actor,(evidence->>'attemptId')::uuid,(evidence->>'choiceOperationId')::uuid,(evidence->>'choiceVersion')::integer);
 RETURN true;
END $fn$;
CREATE OR REPLACE FUNCTION public.oak_check_module_regular_quote() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NEW.purpose='RENEWAL' AND NEW."studentType"='EXPERIENCED' AND EXISTS(
  SELECT 1 FROM public.registration_applications WHERE id=NEW."applicationId" AND "studentType"='NEW_WHITE_BELT')
  AND (NEW."offerCode" NOT IN('EXPERIENCED_GROUP_RENEWAL','EXPERIENCED_ELITE_RENEWAL') OR NOT EXISTS(
   SELECT 1 FROM public.module_regular_quote_sources s WHERE s."checkoutId"=NEW.id AND s."studentId"=NEW."userId")) THEN
  RAISE EXCEPTION 'Module transition quote evidence required' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
