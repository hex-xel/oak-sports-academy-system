-- T013: own renewal eligibility and immutable quotes only. No payment/activation/spending RPC.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;
CREATE FUNCTION public.oak_renewal_preview_counts() RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); grant_id UUID; credits BIGINT; reserved BIGINT;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 grant_id:=(public.oak_current_paid_package()->>'id')::uuid;
 SELECT count(*) INTO credits FROM public.medical_carry_credits WHERE "studentId"=actor AND state='AVAILABLE';
 SELECT count(*) INTO reserved FROM public.session_assignments a JOIN public.group_training_sessions s ON s.id=a."sessionId"
 WHERE a."studentId"=actor AND a."entitlementId"=grant_id AND a.state='ACTIVE'
 AND (s.state='PUBLISHED' OR (s.state='DRAFT' AND s."startsAt">clock_timestamp()))
 AND NOT EXISTS(SELECT 1 FROM public.attendance_records r WHERE r."assignmentId"=a.id AND r.debit=1);
 IF credits>2147483637 OR reserved>2147483647 THEN RAISE EXCEPTION 'Invalid renewal totals' USING ERRCODE='23514'; END IF;
 RETURN jsonb_build_object('packageId',grant_id,'availableMedicalCredits',credits,'reservedSessions',reserved);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_renewal_preview_counts() FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_renewal_preview_counts() TO oak_enrollment_owner;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE OR REPLACE FUNCTION public.oak_renewal_offer_defaults() RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 INSERT INTO public.training_offers(id,code,purpose,"studentType","amountDueCentavos","includesUniform",enabled,"updatedAt") VALUES
 ('00700000-0000-4000-8000-000000000001','MODULE_1_GROUP_RENEWAL','RENEWAL','NEW_WHITE_BELT',399900,false,true,now()),
 ('00700000-0000-4000-8000-000000000002','MODULE_2_GROUP_RENEWAL','RENEWAL','NEW_WHITE_BELT',399900,false,true,now()),
 ('00700000-0000-4000-8000-000000000003','EXPERIENCED_GROUP_RENEWAL','RENEWAL','EXPERIENCED',399900,false,true,now())
 ON CONFLICT(code) DO NOTHING;
END $fn$;
-- Open only untouched closed-foundation defaults, without seeding global rows or overwriting edited fees.
UPDATE public.training_offers SET enabled=true,version=version+1,"updatedAt"=clock_timestamp()
 WHERE purpose='RENEWAL' AND NOT enabled AND version=1 AND "amountDueCentavos"=399900 AND NOT "includesUniform"
 AND ((id='00700000-0000-4000-8000-000000000001' AND code='MODULE_1_GROUP_RENEWAL')
 OR (id='00700000-0000-4000-8000-000000000002' AND code='MODULE_2_GROUP_RENEWAL')
 OR (id='00700000-0000-4000-8000-000000000003' AND code='EXPERIENCED_GROUP_RENEWAL'));
CREATE FUNCTION public.oak_renewal_state() RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); paid JSONB; counts JSONB; summary JSONB; pkg JSONB; modules JSONB:='[]';
 ptr public.enrollment_current_package; e public.student_enrollments; g public.package_entitlements; checked TIMESTAMPTZ(3):=clock_timestamp();
 progress BIGINT:=1; selected_code TEXT; offers JSONB:='[]'; expired BOOLEAN; exhausted BOOLEAN; reason TEXT:='NoPackage';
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
  selected_code:=CASE WHEN paid->>'studentType'='EXPERIENCED' THEN 'EXPERIENCED_GROUP_RENEWAL'
   WHEN EXISTS(SELECT 1 FROM public.module_progress WHERE "enrollmentId"=e.id AND module=1 AND state='COMPLETED') THEN 'MODULE_2_GROUP_RENEWAL' ELSE 'MODULE_1_GROUP_RENEWAL' END;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',o.id,'version',o.version,'code',o.code,'amountDueCentavos',o."amountDueCentavos",'currency','PHP',
   'includesUniform',false,'paidSessions',8,'bonusSessions',2,'enabled',o.enabled)),'[]') INTO offers FROM public.training_offers o WHERE o.purpose='RENEWAL' AND o.code=selected_code AND o.enabled;
 END IF;
 RETURN jsonb_build_object('studentId',actor,'retrievedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'currentPackage',pkg,'currentPackageVersion',ptr.version,'progressVersion',progress,'modules',modules,
  'eligibility',jsonb_build_object('eligible',coalesce(expired OR exhausted,false),'reason',reason),
  'hasPendingPayment',EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "userId"=actor AND status='PENDING'),
  'availableMedicalCredits',counts->'availableMedicalCredits','offers',offers);
END $fn$;
CREATE FUNCTION public.oak_renewal_quote_receipt(p_checkout UUID) RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT jsonb_build_object('id',c.id,'operationId',c."operationId",'purpose','RENEWAL','predecessorPackageId',q."predecessorId",'currentPackageVersion',q."currentPackageVersion",'progressVersion',q."progressVersion",
  'offer',jsonb_build_object('id',c."offerId",'version',c."offerVersion",'code',c."offerCode",'amountDueCentavos',c."amountDueCentavos",'currency','PHP','includesUniform',false,'paidSessions',8,'bonusSessions',2,'enabled',true),
  'module',q.module,'program',c.program,'frequency',c.frequency,'availability',c.availability,'estimatedMedicalCredits',q."estimatedMedicalCredits",'destination',c."destinationSnapshot",
  'createdAt',to_char(c."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
 FROM public.enrollment_checkouts c JOIN public.renewal_checkout_context q ON q."checkoutId"=c.id AND q."userId"=c."userId"
 WHERE c.id=p_checkout AND c."userId"=public.oak_current_user_id() AND c.purpose='RENEWAL'
$fn$;
CREATE FUNCTION public.oak_renewal_quote_audit(p_checkout UUID) RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); head TEXT; saved TIMESTAMPTZ(3); payload TEXT; digest TEXT;
BEGIN
 payload:=encode(sha256(convert_to(jsonb_build_object('checkoutId',p_checkout)::text,'UTF8')),'hex');head:=public.oak_audit_head();saved:=clock_timestamp();
 digest:=encode(sha256(convert_to(head||to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||actor::text||'RENEWAL_CHECKOUT_CREATED'||'EnrollmentCheckout'||p_checkout::text||payload,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash") VALUES(gen_random_uuid(),saved,actor,'RENEWAL_CHECKOUT_CREATED','EnrollmentCheckout',p_checkout::text,payload,head,digest);
END $fn$;
CREATE FUNCTION public.oak_renewal_eligibility() RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id();
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF public.oak_current_paid_package() IS NOT NULL THEN PERFORM public.oak_renewal_offer_defaults(); END IF;
 RETURN public.oak_renewal_state();
END $fn$;
CREATE FUNCTION public.oak_renewal_checkout(p_operation UUID,p_offer UUID,p_offer_version INTEGER,p_current_version INTEGER,p_progress_version INTEGER,p_frequency INTEGER,p_availability TEXT,p_program TEXT,p_destination JSONB) RETURNS JSONB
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
 selected:=CASE WHEN current_state->'currentPackage'->>'module' IS NULL THEN NULL WHEN current_state->'modules'->0->>'state'='Completed' THEN 2 ELSE 1 END;
 code:=CASE selected WHEN 1 THEN 'MODULE_1_GROUP_RENEWAL' WHEN 2 THEN 'MODULE_2_GROUP_RENEWAL' ELSE 'EXPERIENCED_GROUP_RENEWAL' END;
 SELECT * INTO o FROM public.training_offers WHERE id=p_offer FOR SHARE;
 IF o.id IS NULL OR o.purpose<>'RENEWAL' OR o.code<>code OR NOT o.enabled OR o.version<>p_offer_version
  OR (selected IS NULL AND p_program IS NULL) OR (selected IS NOT NULL AND p_program IS NOT NULL) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 checked:=clock_timestamp();
 INSERT INTO public.enrollment_checkouts(id,"userId",purpose,"applicationId","offerId","offerVersion","offerCode","studentType","amountDueCentavos","includesUniform","paidSessions","bonusSessions","classMinutes",frequency,availability,program,"destinationSnapshot","operationId","payloadHash","createdAt")
 VALUES(target,actor,'RENEWAL',e."applicationId",o.id,o.version,o.code,o."studentType",o."amountDueCentavos",false,8,2,90,p_frequency,p_availability,p_program,p_destination,p_operation,digest,checked);
 INSERT INTO public.renewal_checkout_context("checkoutId","userId","enrollmentId","predecessorId","predecessorCycle","currentPackageVersion","progressVersion",module,"operationId","requestHash","estimatedMedicalCredits","retrievedAt")
 VALUES(target,actor,e.id,ptr."entitlementId",ptr."cycleNumber",ptr.version,p_progress_version,selected,p_operation,digest,(current_state->>'availableMedicalCredits')::integer,checked);
 PERFORM public.oak_renewal_quote_audit(target);
 RETURN jsonb_build_object('outcome','OK','receipt',public.oak_renewal_quote_receipt(target));
END $fn$;
CREATE FUNCTION public.oak_renewal_checkout_operation(p_operation UUID) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); target UUID;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 SELECT id INTO target FROM public.enrollment_checkouts WHERE "operationId"=p_operation AND "userId"=actor AND purpose='RENEWAL';
 RETURN public.oak_renewal_quote_receipt(target);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_renewal_state(),public.oak_renewal_quote_receipt(UUID),public.oak_renewal_quote_audit(UUID),public.oak_renewal_eligibility(),
 public.oak_renewal_checkout(UUID,UUID,INTEGER,INTEGER,INTEGER,INTEGER,TEXT,TEXT,JSONB),public.oak_renewal_checkout_operation(UUID) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_renewal_eligibility(),public.oak_renewal_checkout(UUID,UUID,INTEGER,INTEGER,INTEGER,INTEGER,TEXT,TEXT,JSONB),public.oak_renewal_checkout_operation(UUID) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE r TEXT; BEGIN FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_renewal_preview_counts(),public.oak_renewal_state(),public.oak_renewal_quote_receipt(UUID),public.oak_renewal_quote_audit(UUID),public.oak_renewal_eligibility(),public.oak_renewal_checkout(UUID,UUID,INTEGER,INTEGER,INTEGER,INTEGER,TEXT,TEXT,JSONB),public.oak_renewal_checkout_operation(UUID) FROM %I',r); END IF;
END LOOP; END $acl$;
COMMIT;
