-- T008: future Drafts only. No publication, attendance or notification entry point.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
GRANT SELECT(status,"emailVerifiedAt","displayName") ON public.users TO oak_scheduling_owner;
GRANT SELECT(id,"applicationId","dateOfBirth"),UPDATE(id) ON public.student_profiles TO oak_scheduling_owner;
GRANT SELECT ON public.package_entitlements TO oak_scheduling_owner;
GRANT UPDATE(id) ON public.package_entitlements TO oak_scheduling_owner;
GRANT SELECT(id,"userId","applicationId","paymentId") ON public.student_enrollments TO oak_scheduling_owner;
GRANT SELECT(id,"userId","checkoutId",status) ON public.enrollment_payments TO oak_scheduling_owner;
GRANT SELECT(id,"userId","applicationId","studentType",program,frequency,availability,"classMinutes") ON public.enrollment_checkouts TO oak_scheduling_owner;
DO $policies$ DECLARE t TEXT; BEGIN
 FOREACH t IN ARRAY ARRAY['student_profiles','package_entitlements','student_enrollments','enrollment_payments','enrollment_checkouts'] LOOP
  EXECUTE format('CREATE POLICY scheduling_source_read ON public.%I FOR SELECT TO oak_scheduling_owner USING(true)',t);
 END LOOP;
 FOREACH t IN ARRAY ARRAY['student_profiles','package_entitlements'] LOOP
  EXECUTE format('CREATE POLICY scheduling_source_lock ON public.%I FOR UPDATE TO oak_scheduling_owner USING(true) WITH CHECK(true)',t);
 END LOOP;
END $policies$;

-- Private shared eligibility calculation. Callers project no DOB or private snapshot.
CREATE FUNCTION public.oak_schedule_candidate(p_student UUID,p_start TIMESTAMPTZ,p_end TIMESTAMPTZ,
 p_band UUID,p_type public."RegistrationStudentType",p_program TEXT,p_session UUID,p_now TIMESTAMPTZ)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE source RECORD; band public.scheduling_age_bands; years INTEGER; reserved INTEGER; weekly INTEGER;
 week_start TIMESTAMPTZ; week_end TIMESTAMPTZ; issue TEXT;
BEGIN
 SELECT g.id AS grant_id,g."startsAt",g."endsAt",g."totalSessions",g."usedSessions",c.id AS checkout_id,
  c."studentType",c.program,c.frequency,c.availability,c."classMinutes",p."dateOfBirth",u.status,u.role,u."emailVerifiedAt"
 INTO source FROM public.users u JOIN public.student_enrollments e ON e."userId"=u.id
 JOIN public.package_entitlements g ON g."enrollmentId"=e.id AND g."userId"=u.id
 JOIN public.enrollment_payments pay ON pay.id=e."paymentId" AND pay."userId"=u.id AND pay.status='CONFIRMED'
 JOIN public.enrollment_checkouts c ON c.id=pay."checkoutId" AND c."userId"=u.id AND c."applicationId"=e."applicationId"
 JOIN public.student_profiles p ON p."applicationId"=e."applicationId" WHERE u.id=p_student;
 SELECT b.* INTO band FROM public.scheduling_age_bands b WHERE b.id=p_band;
 IF source.grant_id IS NULL OR source.role<>'STUDENT' OR source.status<>'ACTIVE' OR source."emailVerifiedAt" IS NULL THEN issue:='PAID_VALIDITY';
 ELSIF p_start<source."startsAt" OR p_end>source."endsAt" OR source."classMinutes"<>90 THEN issue:='PAID_VALIDITY';
 ELSIF source."studentType"<>p_type OR source.program IS DISTINCT FROM p_program THEN issue:='TRAINING_TYPE';
 ELSE
  years:=extract(year FROM age((p_start AT TIME ZONE 'Asia/Manila')::date,source."dateOfBirth"))::integer;
  IF band.id IS NULL OR years<band."minAge" OR (band."maxAge" IS NOT NULL AND years>band."maxAge") THEN issue:='AGE_BAND';
  ELSIF EXISTS(SELECT 1 FROM generate_series((p_start AT TIME ZONE 'Asia/Manila')::date::timestamp,
    ((p_end-INTERVAL '1 microsecond') AT TIME ZONE 'Asia/Manila')::date::timestamp,INTERVAL '1 day') d
    WHERE (source.availability='weekday' AND extract(isodow FROM d)>5) OR
     (source.availability='weekend' AND extract(isodow FROM d)<6)) THEN issue:='PREFERENCE';
  END IF;
 END IF;
 IF issue IS NOT NULL THEN RETURN jsonb_build_object('eligible',false,'reason',issue); END IF;
 week_start:=date_trunc('week',p_start AT TIME ZONE 'Asia/Manila') AT TIME ZONE 'Asia/Manila';
 week_end:=(date_trunc('week',p_start AT TIME ZONE 'Asia/Manila')+INTERVAL '7 days') AT TIME ZONE 'Asia/Manila';
 SELECT count(*)::integer,count(*) FILTER(WHERE s."startsAt">=week_start AND s."startsAt"<week_end)::integer
 INTO reserved,weekly FROM public.session_assignments a JOIN public.group_training_sessions s ON s.id=a."sessionId"
 WHERE a."studentId"=p_student AND a."entitlementId"=source.grant_id AND a.state='ACTIVE'
  AND s.id IS DISTINCT FROM p_session AND (s.state='PUBLISHED' OR (s.state='DRAFT' AND s."startsAt">p_now));
 IF reserved+1>source."totalSessions"-source."usedSessions" THEN issue:='RESERVATION_BUDGET';
 ELSIF weekly+1>source.frequency THEN issue:='WEEKLY_LIMIT';
 ELSIF EXISTS(SELECT 1 FROM public.session_assignments a JOIN public.group_training_sessions s ON s.id=a."sessionId"
  WHERE a."studentId"=p_student AND a.state='ACTIVE' AND s.id IS DISTINCT FROM p_session
   AND (s.state='PUBLISHED' OR (s.state='DRAFT' AND s."startsAt">p_now)) AND s."startsAt"<p_end AND s."endsAt">p_start) THEN issue:='OVERLAP';
 END IF;
 IF issue IS NOT NULL THEN RETURN jsonb_build_object('eligible',false,'reason',issue); END IF;
 RETURN jsonb_build_object('eligible',true,'entitlementId',source.grant_id,'frequency',source.frequency,'weeklyCount',weekly+1,
  'snapshot',jsonb_build_object('checkoutId',source.checkout_id,'entitlementId',source.grant_id,'age',years,
   'bandId',band.id,'bandVersion',band."policyVersion",'availability',source.availability,'frequency',source.frequency,'program',source.program));
END $fn$;

CREATE FUNCTION public.oak_schedule_draft_audit(p_target UUID,p_hash TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); head TEXT; recorded TIMESTAMPTZ(3); digest TEXT;
BEGIN
 IF actor IS NULL OR p_target IS NULL OR p_hash IS NULL OR p_hash!~'^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'Invalid scheduling audit' USING ERRCODE='22023'; END IF;
 head:=public.oak_audit_head(); recorded:=clock_timestamp();
 digest:=encode(sha256(convert_to(head||to_char(recorded AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||
  actor::text||'SCHEDULE_DRAFT_SAVED'||'TrainingSession'||p_target::text||p_hash,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
 VALUES(gen_random_uuid(),recorded,actor,'SCHEDULE_DRAFT_SAVED','TrainingSession',p_target::text,p_hash,head,digest);
END $fn$;

CREATE FUNCTION public.oak_schedule_draft(p_operation UUID,p_target UUID,p_version INTEGER,p_payload JSONB)
RETURNS TABLE(outcome TEXT,receipt JSONB)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); target UUID:=coalesce(p_target,gen_random_uuid()); old_op public.scheduling_operations;
 old_session public.group_training_sessions; band public.scheduling_age_bands; coach public.scheduling_coaches; area public.training_areas;
 begins TIMESTAMPTZ(3); ends TIMESTAMPTZ(3); checked TIMESTAMPTZ; category public."RegistrationStudentType"; prog TEXT; cap INTEGER;
 students UUID[]; student UUID; candidate JSONB; candidates JSONB:='{}'; warnings JSONB:='[]'; normalized JSONB; digest TEXT;
 result JSONB; revision UUID:=gen_random_uuid(); next_version INTEGER; before_state JSONB; after_state JSONB; held public.session_assignments;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_operation IS NULL OR (p_target IS NULL AND p_version IS NOT NULL) OR
  (p_target IS NOT NULL AND (p_version IS NULL OR p_version<1)) OR p_payload IS NULL OR jsonb_typeof(p_payload)<>'object' OR octet_length(p_payload::text)>8192 OR
  p_payload-ARRAY['startsAt','ageBandId','coachId','areaId','studentType','program','capacity','studentIds']<>'{}'::jsonb OR
  jsonb_typeof(p_payload->'studentIds') IS DISTINCT FROM 'array' OR jsonb_typeof(p_payload->'capacity') IS DISTINCT FROM 'number' OR
  jsonb_typeof(p_payload->'startsAt') IS DISTINCT FROM 'string' OR jsonb_typeof(p_payload->'ageBandId') IS DISTINCT FROM 'string' OR
  jsonb_typeof(p_payload->'coachId') IS DISTINCT FROM 'string' OR jsonb_typeof(p_payload->'areaId') IS DISTINCT FROM 'string' OR
  p_payload->>'studentType' IS NULL OR p_payload->>'studentType' NOT IN('newly-white-belt','experienced') THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END IF;
 IF jsonb_array_length(p_payload->'studentIds')>10 OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_payload->'studentIds') v WHERE jsonb_typeof(v)<>'string') THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END IF;
 BEGIN
  IF (p_payload->>'startsAt')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' OR
   (p_payload->>'capacity')!~'^[0-9]+$' OR EXISTS(SELECT 1 FROM jsonb_each_text(p_payload) v
    WHERE v.key IN('ageBandId','coachId','areaId') AND v.value!~*'^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$') OR
   EXISTS(SELECT 1 FROM jsonb_array_elements_text(p_payload->'studentIds') v WHERE v!~*'^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$') THEN
   RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
  END IF;
  begins:=(p_payload->>'startsAt')::timestamptz; ends:=begins+INTERVAL '90 minutes'; cap:=(p_payload->>'capacity')::integer;
  SELECT coalesce(array_agg(v::uuid ORDER BY v::uuid),'{}'::uuid[]) INTO students FROM jsonb_array_elements_text(p_payload->'studentIds') v;
 EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow OR invalid_datetime_format OR numeric_value_out_of_range THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END;
 prog:=p_payload->>'program'; category:=CASE WHEN p_payload->>'studentType'='experienced' THEN 'EXPERIENCED'::public."RegistrationStudentType" ELSE 'NEW_WHITE_BELT'::public."RegistrationStudentType" END;
 IF cap NOT BETWEEN 3 AND 10 OR NOT isfinite(begins) OR to_char(begins AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>(p_payload->>'startsAt') OR
  cardinality(students)<>(SELECT count(DISTINCT v) FROM unnest(students) v) OR
  (category='NEW_WHITE_BELT' AND p_payload?'program') OR
  (category='EXPERIENCED' AND (prog IS NULL OR prog NOT IN('kyorugi','poomsae','mixed'))) THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 IF cardinality(students)>cap THEN RETURN QUERY SELECT 'CAPACITY'::text,NULL::jsonb; RETURN; END IF;
 normalized:=jsonb_build_object('startsAt',p_payload->>'startsAt','ageBandId',(p_payload->>'ageBandId')::uuid,
  'coachId',(p_payload->>'coachId')::uuid,'areaId',(p_payload->>'areaId')::uuid,'studentType',category,'program',prog,'capacity',cap,'studentIds',to_jsonb(students));
 digest:=encode(sha256(convert_to(jsonb_build_object('target',p_target,'version',p_version,'payload',normalized)::text,'UTF8')),'hex');
 -- Same first lock as T007; sorted enrollment keys coordinate with checkout/payment writers.
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 PERFORM 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN' FOR SHARE;
 IF NOT FOUND OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT o.* INTO old_op FROM public.scheduling_operations o WHERE o."operationId"=p_operation;
 IF old_op."operationId" IS NOT NULL THEN
  IF old_op."actorId"=actor AND old_op.kind IN('CREATE','UPDATE') AND old_op."requestHash"=digest THEN
   RETURN QUERY SELECT 'OK'::text,old_op."resultSnapshot";
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; END IF; RETURN;
 END IF;
 FOR student IN SELECT v FROM (SELECT unnest(students) v UNION SELECT a."studentId" FROM public.session_assignments a WHERE a."sessionId"=p_target AND a.state='ACTIVE') ids ORDER BY v LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended('oak.enrollment:'||student::text,0));
 END LOOP;
 PERFORM 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN' FOR SHARE;
 IF NOT FOUND OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 PERFORM 1 FROM public.users u WHERE u.id=ANY(students) ORDER BY u.id FOR SHARE;
 PERFORM p.id FROM public.student_profiles p JOIN public.student_enrollments e ON e."applicationId"=p."applicationId" WHERE e."userId"=ANY(students) ORDER BY p.id FOR SHARE OF p;
 PERFORM g.id FROM public.package_entitlements g WHERE g."userId"=ANY(students) ORDER BY g.id FOR SHARE;
 IF p_target IS NOT NULL THEN
  SELECT s.* INTO old_session FROM public.group_training_sessions s WHERE s.id=target FOR UPDATE;
  IF old_session.id IS NULL THEN RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::jsonb; RETURN; END IF;
  IF old_session.state<>'DRAFT' OR old_session.version<>p_version OR p_version=2147483647 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 END IF;
 SELECT b.* INTO band FROM public.scheduling_age_bands b WHERE b.id=(p_payload->>'ageBandId')::uuid;
 SELECT c.* INTO coach FROM public.scheduling_coaches c WHERE c.id=(p_payload->>'coachId')::uuid FOR SHARE;
 SELECT a.* INTO area FROM public.training_areas a WHERE a.id=(p_payload->>'areaId')::uuid FOR SHARE;
 checked:=clock_timestamp();
 IF begins<=checked OR (old_session.id IS NOT NULL AND old_session."startsAt"<=checked) THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 IF band.id IS NULL OR coach.id IS NULL OR area.id IS NULL OR NOT coach.active OR NOT area.active THEN RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.scheduling_availability w WHERE w."coachId"=coach.id AND w."startsAt"<=begins AND w."endsAt">=ends) OR
  NOT EXISTS(SELECT 1 FROM public.scheduling_availability w WHERE w."areaId"=area.id AND w."startsAt"<=begins AND w."endsAt">=ends) THEN RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN; END IF;
 IF EXISTS(SELECT 1 FROM public.group_training_sessions s WHERE s.id<>target AND (s."coachId"=coach.id OR s."areaId"=area.id)
  AND (s.state='PUBLISHED' OR (s.state='DRAFT' AND s."startsAt">checked)) AND s."startsAt"<ends AND s."endsAt">begins) THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 FOREACH student IN ARRAY students LOOP
  candidate:=public.oak_schedule_candidate(student,begins,ends,band.id,category,prog,target,checked);
  IF NOT (candidate->>'eligible')::boolean THEN RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN; END IF;
  candidates:=candidates||jsonb_build_object(student::text,candidate);
  IF (candidate->>'weeklyCount')::integer<(candidate->>'frequency')::integer THEN
   warnings:=warnings||jsonb_build_array(jsonb_build_object('studentId',student,'code','WEEKLY_SHORTFALL'));
  END IF;
 END LOOP;
 IF begins<=clock_timestamp() OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 next_version:=CASE WHEN p_target IS NULL THEN 1 ELSE p_version+1 END;
 IF p_target IS NULL THEN
  INSERT INTO public.group_training_sessions(id,"ageBandId","ageBandVersion","coachId","areaId","studentType",program,"startsAt","endsAt",capacity,"displaySnapshot","createdById","updatedById")
  VALUES(target,band.id,band."policyVersion",coach.id,area.id,category,prog,begins,ends,cap,jsonb_build_object('coachName',coach."displayName",'areaName',area."displayName"),actor,actor);
 ELSE
  SELECT jsonb_build_object('startsAt',old_session."startsAt",'endsAt',old_session."endsAt",'coachId',old_session."coachId",'areaId',old_session."areaId",'ageBandId',old_session."ageBandId",'studentType',old_session."studentType",'program',old_session.program,'capacity',old_session.capacity,
   'studentIds',coalesce((SELECT jsonb_agg(a."studentId" ORDER BY a."studentId") FROM public.session_assignments a WHERE a."sessionId"=target AND a.state='ACTIVE'),'[]'::jsonb)) INTO before_state;
  UPDATE public.group_training_sessions SET "ageBandId"=band.id,"ageBandVersion"=band."policyVersion","coachId"=coach.id,"areaId"=area.id,
   "studentType"=category,program=prog,"startsAt"=begins,"endsAt"=ends,capacity=cap,version=next_version,
   "displaySnapshot"=jsonb_build_object('coachName',coach."displayName",'areaName',area."displayName"),"updatedById"=actor,"updatedAt"=clock_timestamp() WHERE id=target;
 END IF;
 UPDATE public.session_assignments SET state='RELEASED',version=version+1,"releasedAt"=checked,"releaseReason"='Draft roster replaced',"updatedAt"=checked
 WHERE "sessionId"=target AND state='ACTIVE' AND NOT ("studentId"=ANY(students));
 FOREACH student IN ARRAY students LOOP
  candidate:=candidates->student::text;
  SELECT a.* INTO held FROM public.session_assignments a WHERE a."sessionId"=target AND a."studentId"=student;
  IF held.id IS NULL THEN
   INSERT INTO public.session_assignments(id,"sessionId","studentId","entitlementId","eligibilitySnapshot","createdById")
   VALUES(gen_random_uuid(),target,student,(candidate->>'entitlementId')::uuid,candidate->'snapshot',actor);
  ELSE
   IF held."entitlementId"<>(candidate->>'entitlementId')::uuid THEN RAISE EXCEPTION 'Immutable entitlement changed' USING ERRCODE='23514'; END IF;
   UPDATE public.session_assignments SET state='ACTIVE',version=version+1,"releasedAt"=NULL,"releaseReason"=NULL,
    "eligibilitySnapshot"=candidate->'snapshot',"updatedAt"=checked WHERE id=held.id;
  END IF;
 END LOOP;
 after_state:=normalized||jsonb_build_object('endsAt',to_char(ends AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
 result:=jsonb_build_object('operationId',p_operation,'targetId',target,'resource','session','version',next_version,'status','Draft','warnings',warnings,
  'revisionId',revision,'assignmentIds',coalesce((SELECT jsonb_agg(a.id ORDER BY a.id) FROM public.session_assignments a WHERE a."sessionId"=target AND a.state='ACTIVE'),'[]'::jsonb));
 INSERT INTO public.scheduling_operations("operationId","actorId",kind,"targetId","requestHash","resultSnapshot") VALUES(p_operation,actor,
  CASE WHEN p_target IS NULL THEN 'CREATE'::public."ScheduleMutationKind" ELSE 'UPDATE'::public."ScheduleMutationKind" END,target,digest,result);
 INSERT INTO public.schedule_revisions(id,"sessionId",version,"actorId","operationId","beforeSnapshot","afterSnapshot")
 VALUES(revision,target,next_version,actor,p_operation,before_state,after_state);
 PERFORM public.oak_schedule_draft_audit(target,digest);
 RETURN QUERY SELECT 'OK'::text,result;
END $fn$;

-- Explicit Admin policy initialization, not a side effect of reads or a fabricated resource timetable.
CREATE FUNCTION public.oak_schedule_initialize_bands(p_operation UUID) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); prior public.scheduling_operations; bands JSONB; target UUID;
 digest TEXT:=encode(sha256(convert_to('oak.scheduling.fixed-bands.v1','UTF8')),'hex'); result JSONB;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_operation IS NULL THEN RAISE EXCEPTION 'Operation required' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 PERFORM 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN' FOR SHARE;
 IF NOT FOUND OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT o.* INTO prior FROM public.scheduling_operations o WHERE o."operationId"=p_operation;
 IF prior."operationId" IS NOT NULL THEN
  IF prior."actorId"<>actor OR prior.kind<>'CONFIG' OR prior."requestHash"<>digest THEN RAISE EXCEPTION 'Operation conflict' USING ERRCODE='40001'; END IF;
  RETURN prior."resultSnapshot";
 END IF;
 INSERT INTO public.scheduling_age_bands(id,code,"minAge","maxAge","policyVersion") VALUES
  (gen_random_uuid(),'AGE_3_5',3,5,1),(gen_random_uuid(),'AGE_6_10',6,10,1),
  (gen_random_uuid(),'AGE_11_15',11,15,1),(gen_random_uuid(),'AGE_16_PLUS',16,NULL,1)
 ON CONFLICT(code,"policyVersion") DO NOTHING;
 SELECT jsonb_agg(jsonb_build_object('id',b.id,'code',b.code,'minAge',b."minAge",'maxAge',b."maxAge",'policyVersion',b."policyVersion") ORDER BY b."minAge")
 INTO bands FROM public.scheduling_age_bands b WHERE b."policyVersion"=1;
 target:=(bands->0->>'id')::uuid; result:=jsonb_build_object('operationId',p_operation,'bands',bands);
 INSERT INTO public.scheduling_operations("operationId","actorId",kind,"targetId","requestHash","resultSnapshot") VALUES(p_operation,actor,'CONFIG',target,digest,result);
 PERFORM public.oak_schedule_audit(target,digest);
 RETURN result;
END $fn$;

CREATE FUNCTION public.oak_schedule_eligible(p_session UUID,p_cursor UUID,p_limit INTEGER,p_search TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE s public.group_training_sessions; actor UUID:=public.oak_current_user_id(); checked TIMESTAMPTZ:=clock_timestamp();
 rows JSONB; next_id UUID;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR (p_search IS NOT NULL AND char_length(btrim(p_search)) NOT BETWEEN 1 AND 80) THEN RAISE EXCEPTION 'Invalid query' USING ERRCODE='22023'; END IF;
 SELECT x.* INTO s FROM public.group_training_sessions x WHERE x.id=p_session;
 IF s.id IS NULL THEN RAISE EXCEPTION 'Session unavailable' USING ERRCODE='42501'; END IF;
 IF s.state<>'DRAFT' OR s."startsAt"<=checked THEN RETURN jsonb_build_object('items','[]'::jsonb,'nextCursor',NULL); END IF;
 IF p_cursor IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.users u JOIN public.student_enrollments e ON e."userId"=u.id WHERE u.id=p_cursor) THEN RAISE EXCEPTION 'Invalid cursor' USING ERRCODE='22023'; END IF;
 WITH candidates AS (
  SELECT u.id,u."displayName",public.oak_schedule_candidate(u.id,s."startsAt",s."endsAt",s."ageBandId",s."studentType",s.program,s.id,checked) AS eligibility
  FROM public.users u JOIN public.student_enrollments e ON e."userId"=u.id WHERE u.role='STUDENT'
   AND (p_cursor IS NULL OR u.id>p_cursor) AND (p_search IS NULL OR strpos(lower(u."displayName"),lower(btrim(p_search)))>0)
  ORDER BY u.id LIMIT p_limit+1
 ) SELECT coalesce(jsonb_agg(jsonb_build_object('studentId',id,'studentName',"displayName",'eligible',(eligibility->>'eligible')::boolean,
  'reason',eligibility->>'reason') ORDER BY id),'[]'::jsonb) INTO rows FROM candidates;
 IF jsonb_array_length(rows)>p_limit THEN
  next_id:=(rows->(p_limit-1)->>'studentId')::uuid; rows:=rows-p_limit;
 END IF;
 RETURN jsonb_build_object('items',rows,'nextCursor',next_id);
END $fn$;

GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
DO $secure$ DECLARE f RECORD; r TEXT; BEGIN
 FOR f IN SELECT p.oid::regprocedure signature,p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='public' AND p.proname IN('oak_schedule_candidate','oak_schedule_draft','oak_schedule_eligible','oak_schedule_draft_audit','oak_schedule_initialize_bands') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,oak_runtime',f.signature);
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f.signature,r); END IF;
  END LOOP;
  IF f.proname IN('oak_schedule_draft','oak_schedule_eligible','oak_schedule_initialize_bands') THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO oak_runtime',f.signature); END IF;
  EXECUTE format('ALTER FUNCTION %s OWNER TO oak_scheduling_owner',f.signature);
 END LOOP;
END $secure$;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
COMMIT;
