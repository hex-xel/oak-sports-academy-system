BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_1_repeat_renewal(p_student uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=public.oak_current_user_id() AND
  (role='ADMIN' OR (role='STUDENT' AND id=p_student))) THEN RAISE EXCEPTION 'Authorized session required' USING ERRCODE='42501'; END IF;
 RETURN EXISTS(SELECT 1 FROM public.module_checklist_attempts a
  JOIN LATERAL(SELECT c.choice FROM public.module_checklist_choices c WHERE c."attemptId"=a.id AND c."studentId"=p_student ORDER BY c.version DESC LIMIT 1) selected ON selected.choice='repeat'
  JOIN public.student_enrollments e ON e."userId"=p_student
  JOIN public.registration_applications registration ON registration.id=e."applicationId" AND registration."currentUserId"=p_student
  WHERE a."studentId"=p_student AND a.module=1 AND registration."studentType"='NEW_WHITE_BELT'
   AND registration.stage='SUBMITTED' AND registration.status IN('APPROVED','ENROLLED')
   AND EXISTS(SELECT 1 FROM public.module_progress WHERE "userId"=p_student AND "enrollmentId"=e.id AND module=1 AND state='COMPLETED')
   AND NOT EXISTS(SELECT 1 FROM public.module_checklist_attempts newer WHERE newer."studentId"=p_student AND (newer."recordedAt",newer.id)>(a."recordedAt",a.id)));
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_1_repeat_renewal(uuid) FROM PUBLIC,oak_runtime;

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
   'includesUniform',false,'paidSessions',8,'bonusSessions',2,'enabled',o.enabled) ORDER BY CASE WHEN o.code='EXPERIENCED_ELITE_RENEWAL' THEN 1 ELSE 0 END,o.code),'[]') INTO offers FROM public.training_offers o WHERE o.purpose='RENEWAL' AND (o.code=selected_code OR (paid->>'studentType'='EXPERIENCED' AND o.code='EXPERIENCED_ELITE_RENEWAL' AND EXISTS(SELECT 1 FROM public.registration_applications original WHERE original.id=e."applicationId" AND original."studentType"='EXPERIENCED'))) AND o.enabled;
 END IF;
 RETURN jsonb_build_object('studentId',actor,'retrievedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'currentPackage',pkg,'currentPackageVersion',ptr.version,'progressVersion',progress,'modules',modules,
  'eligibility',jsonb_build_object('eligible',coalesce(expired OR exhausted,false),'reason',reason),
  'hasPendingPayment',EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "userId"=actor AND status='PENDING'),
  'repeatModule1Available',coalesce(repeat_one,false),'regularTransitionAvailable',coalesce(transition,false),'availableMedicalCredits',counts->'availableMedicalCredits','offers',offers);
END $fn$;
CREATE OR REPLACE FUNCTION public.oak_renewal_checkout(p_operation UUID,p_offer UUID,p_offer_version INTEGER,p_current_version INTEGER,p_progress_version INTEGER,p_frequency INTEGER,p_availability TEXT,p_program TEXT,p_destination JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); old_quote public.enrollment_checkouts; current_state JSONB; o public.training_offers;
 e public.student_enrollments; ptr public.enrollment_current_package; target UUID:=gen_random_uuid(); checked TIMESTAMPTZ(3); digest TEXT; selected INTEGER; code TEXT;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF p_operation IS NULL OR p_offer IS NULL OR p_offer_version IS NULL OR p_offer_version<1 OR p_current_version IS NULL OR p_current_version<1 OR p_progress_version IS NULL OR p_progress_version<1
 OR p_frequency IS NULL OR p_frequency NOT IN(2,3) OR p_availability IS NULL OR p_availability NOT IN('weekday','weekend') OR (p_program IS NOT NULL AND p_program NOT IN('kyorugi','poomsae','mixed')) THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 digest:=encode(sha256(convert_to(jsonb_build_object('offer',p_offer,'offerVersion',p_offer_version,'currentVersion',p_current_version,'progressVersion',p_progress_version,'frequency',p_frequency,'availability',p_availability,'program',p_program)::text,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||actor::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-checkout-operation:'||p_operation::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT * INTO old_quote FROM public.enrollment_checkouts WHERE "operationId"=p_operation;
 IF old_quote.id IS NOT NULL THEN
  IF old_quote."userId"=actor AND old_quote.purpose='RENEWAL' AND old_quote."payloadHash"=digest THEN RETURN jsonb_build_object('outcome','OK','receipt',public.oak_renewal_quote_receipt(old_quote.id)); END IF;
  RETURN jsonb_build_object('outcome','CONFLICT');
 END IF;
 IF p_destination IS NULL OR jsonb_typeof(p_destination)<>'object' THEN RETURN jsonb_build_object('outcome','DESTINATION'); END IF;
 IF (SELECT count(*) FROM jsonb_object_keys(p_destination))<>3 OR coalesce(p_destination->>'mode','') NOT IN('synthetic','live')
  OR jsonb_typeof(p_destination->'gcash') IS DISTINCT FROM 'object' OR jsonb_typeof(p_destination->'qrPh') IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('outcome','DESTINATION'); END IF;
 IF (SELECT count(*) FROM jsonb_object_keys(p_destination->'gcash'))<>2 OR (SELECT count(*) FROM jsonb_object_keys(p_destination->'qrPh'))<>2
  OR jsonb_typeof(p_destination->'gcash'->'payeeName') IS DISTINCT FROM 'string' OR jsonb_typeof(p_destination->'qrPh'->'payeeName') IS DISTINCT FROM 'string'
  OR jsonb_typeof(p_destination->'gcash'->'assetVersion') IS DISTINCT FROM 'string' OR jsonb_typeof(p_destination->'qrPh'->'assetVersion') IS DISTINCT FROM 'string'
  OR coalesce(p_destination->'gcash'->>'assetVersion','')!~'^[0-9a-f]{64}$' OR coalesce(p_destination->'qrPh'->>'assetVersion','')!~'^[0-9a-f]{64}$'
  OR coalesce(char_length(btrim(p_destination->'gcash'->>'payeeName')),0) NOT BETWEEN 1 AND 200 OR coalesce(char_length(btrim(p_destination->'qrPh'->>'payeeName')),0) NOT BETWEEN 1 AND 200 THEN RETURN jsonb_build_object('outcome','DESTINATION'); END IF;
 PERFORM public.oak_renewal_offer_defaults(); current_state:=public.oak_renewal_state();
 IF current_state->'currentPackage'='null'::jsonb OR NOT (current_state->'eligibility'->>'eligible')::boolean OR (current_state->>'hasPendingPayment')::boolean
  OR (current_state->>'currentPackageVersion')::integer<>p_current_version OR (current_state->>'progressVersion')::integer<>p_progress_version THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 SELECT * INTO e FROM public.student_enrollments WHERE "userId"=actor;
 SELECT * INTO ptr FROM public.enrollment_current_package WHERE "enrollmentId"=e.id AND "userId"=actor FOR UPDATE;
 selected:=CASE WHEN (current_state->>'regularTransitionAvailable')::boolean OR current_state->'currentPackage'->>'module' IS NULL THEN NULL WHEN (current_state->>'repeatModule1Available')::boolean THEN 1 WHEN current_state->'modules'->0->>'state'='Completed' THEN 2 ELSE 1 END;
 code:=CASE selected WHEN 1 THEN 'MODULE_1_GROUP_RENEWAL' WHEN 2 THEN 'MODULE_2_GROUP_RENEWAL' ELSE 'EXPERIENCED_GROUP_RENEWAL' END;
 SELECT * INTO o FROM public.training_offers WHERE id=p_offer FOR SHARE;
 IF o.id IS NULL OR o.purpose<>'RENEWAL' OR (selected IS NOT NULL AND o.code<>code) OR (selected IS NULL AND (o."studentType"<>'EXPERIENCED' OR o.code NOT IN('EXPERIENCED_GROUP_RENEWAL','EXPERIENCED_ELITE_RENEWAL'))) OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(current_state->'offers') offered WHERE offered->>'id'=o.id::text) OR NOT o.enabled OR o.version<>p_offer_version
  OR (selected IS NULL AND p_program IS NULL) OR (selected IS NOT NULL AND p_program IS NOT NULL) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 checked:=clock_timestamp();
 INSERT INTO public.enrollment_checkouts(id,"userId",purpose,"applicationId","offerId","offerVersion","offerCode","studentType","amountDueCentavos","includesUniform","paidSessions","bonusSessions","classMinutes",frequency,availability,program,"destinationSnapshot","operationId","payloadHash","createdAt")
 VALUES(target,actor,'RENEWAL',e."applicationId",o.id,o.version,o.code,o."studentType",o."amountDueCentavos",false,o."paidSessions",o."bonusSessions",o."classMinutes",p_frequency,p_availability,p_program,p_destination,p_operation,digest,checked);
 INSERT INTO public.renewal_checkout_context("checkoutId","userId","enrollmentId","predecessorId","predecessorCycle","currentPackageVersion","progressVersion",module,"operationId","requestHash","estimatedMedicalCredits","retrievedAt")
 VALUES(target,actor,e.id,ptr."entitlementId",ptr."cycleNumber",ptr.version,p_progress_version,selected,p_operation,digest,(current_state->>'availableMedicalCredits')::integer,checked);
 IF (current_state->>'regularTransitionAvailable')::boolean AND NOT public.oak_module_regular_quote_bind(target) THEN RAISE EXCEPTION 'Regular transition source changed' USING ERRCODE='23514'; END IF;
 PERFORM public.oak_renewal_quote_audit(target);
 RETURN jsonb_build_object('outcome','OK','receipt',public.oak_renewal_quote_receipt(target));
END $fn$;

RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
CREATE OR REPLACE FUNCTION public.oak_guard_renewal_context() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE c public.enrollment_checkouts%ROWTYPE; ptr public.enrollment_current_package%ROWTYPE; selected INTEGER; progress BIGINT;
BEGIN
 SELECT * INTO c FROM public.enrollment_checkouts WHERE id=NEW."checkoutId";
 SELECT * INTO ptr FROM public.enrollment_current_package WHERE "enrollmentId"=NEW."enrollmentId" AND "userId"=NEW."userId";
 SELECT 1+count(*) INTO progress FROM public.module_progress_revisions WHERE "enrollmentId"=NEW."enrollmentId" AND "userId"=NEW."userId";
 selected:=CASE WHEN public.oak_module_1_repeat_renewal(NEW."userId") THEN 1 WHEN EXISTS(SELECT 1 FROM public.module_progress WHERE "enrollmentId"=NEW."enrollmentId" AND module=1 AND state='COMPLETED') THEN 2 ELSE 1 END;
 IF c.id IS NULL OR c.purpose<>'RENEWAL' OR c."userId"<>NEW."userId" OR c."operationId"<>NEW."operationId" OR c."payloadHash"<>NEW."requestHash" OR
  ptr."enrollmentId" IS NULL OR ptr."entitlementId"<>NEW."predecessorId" OR ptr."cycleNumber"<>NEW."predecessorCycle" OR ptr.version<>NEW."currentPackageVersion" OR
  NEW."progressVersion"::bigint<>progress OR
  (c."studentType"='NEW_WHITE_BELT' AND (NEW.module IS DISTINCT FROM selected OR c."offerCode"<>CASE selected WHEN 1 THEN 'MODULE_1_GROUP_RENEWAL' ELSE 'MODULE_2_GROUP_RENEWAL' END)) OR
  (c."studentType"='EXPERIENCED' AND (NEW.module IS NOT NULL OR c."offerCode" NOT IN('EXPERIENCED_GROUP_RENEWAL','EXPERIENCED_ELITE_RENEWAL'))) THEN
  RAISE EXCEPTION 'Invalid renewal quote source' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;
COMMIT;
