-- T006: atomic explicit after-end attendance and consumption/reservation compatibility.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
GRANT SELECT("assignmentId",debit) ON public.attendance_records TO oak_scheduling_owner;
CREATE POLICY attendance_scheduling_usage_read ON public.attendance_records FOR SELECT TO oak_scheduling_owner USING(true);
GRANT EXECUTE ON FUNCTION public.oak_current_user_id(),public.oak_audit_head() TO oak_attendance_owner;
GRANT SELECT(id,role),UPDATE(id) ON public.users TO oak_attendance_owner;
CREATE POLICY attendance_actor_read ON public.users FOR SELECT TO oak_attendance_owner USING(true);
CREATE POLICY attendance_actor_lock ON public.users FOR UPDATE TO oak_attendance_owner USING(true) WITH CHECK(true);
GRANT SELECT,UPDATE(id) ON public.group_training_sessions,public.session_assignments TO oak_attendance_owner;
CREATE POLICY attendance_session_read ON public.group_training_sessions FOR SELECT TO oak_attendance_owner USING(true);
CREATE POLICY attendance_session_lock ON public.group_training_sessions FOR UPDATE TO oak_attendance_owner USING(true) WITH CHECK(true);
CREATE POLICY attendance_assignment_read ON public.session_assignments FOR SELECT TO oak_attendance_owner USING(true);
CREATE POLICY attendance_assignment_lock ON public.session_assignments FOR UPDATE TO oak_attendance_owner USING(true) WITH CHECK(true);
GRANT SELECT ON public.student_enrollments,public.enrollment_payments TO oak_attendance_owner;
CREATE POLICY attendance_enrollment_read ON public.student_enrollments FOR SELECT TO oak_attendance_owner USING(true);
CREATE POLICY attendance_payment_read ON public.enrollment_payments FOR SELECT TO oak_attendance_owner USING(true);
GRANT INSERT ON public.audit_logs TO oak_attendance_owner;
CREATE POLICY attendance_actor_audit ON public.audit_logs FOR INSERT TO oak_attendance_owner WITH CHECK("userId"=public.oak_current_user_id());
-- Receipt is inserted once at the end; revisions may reference it within the same
-- atomic transaction, but cannot commit without the original actor-bound receipt.
ALTER TABLE public.attendance_revisions ALTER CONSTRAINT attendance_revision_operation_actor DEFERRABLE INITIALLY DEFERRED;
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;

CREATE FUNCTION public.oak_attendance_audit(p_session UUID,p_hash TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); head TEXT; recorded TIMESTAMPTZ(3); digest TEXT;
BEGIN
 IF actor IS NULL OR p_session IS NULL OR p_hash IS NULL OR p_hash!~'^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'Invalid attendance audit' USING ERRCODE='22023'; END IF;
 head:=public.oak_audit_head(); recorded:=clock_timestamp();
 digest:=encode(sha256(convert_to(head||to_char(recorded AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||actor::text||'ATTENDANCE_MARKED'||'TrainingSession'||p_session::text||p_hash,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
 VALUES(gen_random_uuid(),recorded,actor,'ATTENDANCE_MARKED','TrainingSession',p_session::text,p_hash,head,digest);
END $fn$;

CREATE FUNCTION public.oak_attendance_mark(p_session UUID,p_payload JSONB)
RETURNS TABLE(outcome TEXT,receipt JSONB)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); operation UUID; source_version INTEGER; checked TIMESTAMPTZ(3);
 s public.group_training_sessions; a public.session_assignments; g public.package_entitlements;
 current_mark public.attendance_records; prior public.attendance_operations; credit public.medical_carry_credits;
 item JSONB; stage JSONB; normalized JSONB; choices JSONB:='[]'; work JSONB:='[]'; result JSONB; outputs JSONB:='[]';
 student UUID; assignment UUID; expected INTEGER; mark_value TEXT; why TEXT; digest TEXT; before_mark TEXT;
 record_id UUID; revision_id UUID; entry_id UUID; episode UUID; credit_revision UUID; delta INTEGER; used INTEGER; reserved INTEGER;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_session IS NULL OR p_payload IS NULL OR jsonb_typeof(p_payload)<>'object' OR octet_length(p_payload::text)>16384 OR
  p_payload-ARRAY['operationId','expectedSessionVersion','confirmed','changes']<>'{}'::jsonb OR
  jsonb_typeof(p_payload->'operationId') IS DISTINCT FROM 'string' OR (p_payload->>'operationId')!~*'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR
  jsonb_typeof(p_payload->'expectedSessionVersion') IS DISTINCT FROM 'number' OR (p_payload->>'expectedSessionVersion')!~'^[1-9][0-9]{0,9}$' OR
  (p_payload->>'expectedSessionVersion')::numeric>2147483647 OR p_payload->'confirmed' IS DISTINCT FROM 'true'::jsonb OR
  jsonb_typeof(p_payload->'changes') IS DISTINCT FROM 'array' THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 IF jsonb_array_length(p_payload->'changes') NOT BETWEEN 1 AND 10 THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 operation:=(p_payload->>'operationId')::uuid; source_version:=(p_payload->>'expectedSessionVersion')::integer;
 FOR item IN SELECT value FROM jsonb_array_elements(p_payload->'changes') LOOP
  IF jsonb_typeof(item)<>'object' OR item-ARRAY['assignmentId','expectedAttendanceVersion','mark','correctionReason']<>'{}'::jsonb OR
   jsonb_typeof(item->'assignmentId') IS DISTINCT FROM 'string' OR (item->>'assignmentId')!~*'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR
   jsonb_typeof(item->'expectedAttendanceVersion') IS DISTINCT FROM 'number' OR (item->>'expectedAttendanceVersion')!~'^(0|[1-9][0-9]{0,9})$' OR
   (item->>'expectedAttendanceVersion')::numeric>2147483646 OR jsonb_typeof(item->'mark') IS DISTINCT FROM 'string' OR
   (item->>'mark') NOT IN('Unmarked','Present','Absent') THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
  expected:=(item->>'expectedAttendanceVersion')::integer; why:=NULL;
  IF item?'correctionReason' THEN
   IF jsonb_typeof(item->'correctionReason') IS DISTINCT FROM 'string' THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
   why:=btrim(item->>'correctionReason');
   IF char_length(why) NOT BETWEEN 1 AND 300 THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
  END IF;
  IF (expected>0 AND why IS NULL) OR (expected=0 AND item->>'mark'='Unmarked') THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
  choices:=choices||jsonb_build_array(jsonb_build_object('assignmentId',(item->>'assignmentId')::uuid,'expectedAttendanceVersion',expected,'mark',item->>'mark','correctionReason',why));
 END LOOP;
 IF (SELECT count(DISTINCT value->>'assignmentId') FROM jsonb_array_elements(choices))<>jsonb_array_length(choices) THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 SELECT jsonb_agg(value ORDER BY value->>'assignmentId') INTO choices FROM jsonb_array_elements(choices);
 normalized:=jsonb_build_object('sessionId',p_session,'version',source_version,'confirmed',true,'changes',choices);
 digest:=encode(sha256(convert_to(normalized::text,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 PERFORM 1 FROM public.users WHERE id=actor AND role='ADMIN' FOR SHARE;
 IF NOT FOUND OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT * INTO prior FROM public.attendance_operations WHERE "operationId"=operation;
 IF prior."operationId" IS NOT NULL THEN
  IF prior."actorId"=actor AND prior."sessionId"=p_session AND prior."requestHash"=digest THEN RETURN QUERY SELECT 'OK'::text,prior.receipt;
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; END IF;
  RETURN;
 END IF;
 SELECT * INTO s FROM public.group_training_sessions WHERE id=p_session FOR UPDATE;
 IF s.id IS NULL OR s.state<>'PUBLISHED' OR s."publishedAt" IS NULL OR s.version<>source_version THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 checked:=clock_timestamp();
 IF s."endsAt">checked THEN RETURN QUERY SELECT 'NOT_ENDED'::text,NULL::jsonb; RETURN; END IF;
 -- Same academy-first/sorted-enrollment order as scheduling and payment writers.
 FOR student IN SELECT DISTINCT x."studentId" FROM public.session_assignments x
  WHERE x."sessionId"=p_session AND x.id IN(SELECT (value->>'assignmentId')::uuid FROM jsonb_array_elements(choices)) ORDER BY x."studentId" LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended('oak.enrollment:'||student::text,0));
 END LOOP;
 FOR item IN SELECT value FROM jsonb_array_elements(choices) LOOP
  assignment:=(item->>'assignmentId')::uuid; expected:=(item->>'expectedAttendanceVersion')::integer; mark_value:=upper(item->>'mark');
  SELECT * INTO a FROM public.session_assignments WHERE id=assignment FOR UPDATE;
  IF a.id IS NULL OR a."sessionId"<>s.id OR a.state<>'ACTIVE' OR a."publishedAt" IS NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  SELECT * INTO g FROM public.package_entitlements WHERE id=a."entitlementId" AND "userId"=a."studentId" FOR UPDATE;
  IF g.id IS NULL OR s."startsAt"<g."startsAt" OR s."endsAt">g."endsAt" OR NOT EXISTS(
   SELECT 1 FROM public.student_enrollments e JOIN public.enrollment_payments p ON p.id=e."paymentId" AND p."userId"=e."userId"
   WHERE e.id=g."enrollmentId" AND e."userId"=g."userId" AND p.status='CONFIRMED') THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  SELECT * INTO current_mark FROM public.attendance_records WHERE "assignmentId"=a.id FOR UPDATE;
  before_mark:=coalesce(current_mark.mark,'UNMARKED');
  IF coalesce(current_mark.version,0)<>expected OR before_mark=mark_value OR
   coalesce(current_mark.debit,0)<>(SELECT coalesce(sum(e.delta),0) FROM public.package_session_entries e WHERE e."attendanceId"=current_mark.id) OR
   coalesce(current_mark.version,0)<>(SELECT coalesce(max(r.version),0) FROM public.attendance_revisions r WHERE r."attendanceId"=current_mark.id) OR
   g."usedSessions"<>(SELECT coalesce(sum(e.delta),0) FROM public.package_session_entries e WHERE e."entitlementId"=g.id) THEN
   RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN;
  END IF;
  delta:=(CASE WHEN mark_value='UNMARKED' THEN 0 ELSE 1 END)-coalesce(current_mark.debit,0);
  IF g."usedSessions"+delta NOT BETWEEN 0 AND g."totalSessions" THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  work:=work||jsonb_build_array(item||jsonb_build_object('studentId',a."studentId",'entitlementId',g.id,'oldMark',before_mark,
   'oldDebit',coalesce(current_mark.debit,0),'recordId',coalesce(current_mark.id,gen_random_uuid()),'delta',delta,
   'episodeId',CASE WHEN mark_value='ABSENT' THEN coalesce(current_mark."absenceEpisodeId",gen_random_uuid()) ELSE NULL END));
 END LOOP;
 -- All expected/source checks precede the first write; any later exception aborts the transaction.
 FOR stage IN SELECT value FROM jsonb_array_elements(work) LOOP
  record_id:=(stage->>'recordId')::uuid; episode:=(stage->>'episodeId')::uuid; expected:=(stage->>'expectedAttendanceVersion')::integer;
  mark_value:=upper(stage->>'mark'); delta:=(stage->>'delta')::integer; revision_id:=gen_random_uuid(); entry_id:=gen_random_uuid(); credit_revision:=NULL;
  IF expected=0 THEN
   INSERT INTO public.attendance_records(id,"assignmentId","studentId","sessionId","entitlementId",mark,debit,version,"absenceEpisodeId","updatedById","updatedAt")
   VALUES(record_id,(stage->>'assignmentId')::uuid,(stage->>'studentId')::uuid,s.id,(stage->>'entitlementId')::uuid,mark_value,1,1,episode,actor,checked);
  ELSE
   UPDATE public.attendance_records SET mark=mark_value,debit=CASE WHEN mark_value='UNMARKED' THEN 0 ELSE 1 END,
    version=expected+1,"absenceEpisodeId"=episode,"updatedById"=actor,"updatedAt"=checked WHERE id=record_id;
  END IF;
  INSERT INTO public.attendance_revisions(id,"attendanceId","entitlementId","studentId",version,"oldMark","newMark","oldDebit","newDebit","actorId","operationId","correctionReason","createdAt")
  VALUES(revision_id,record_id,(stage->>'entitlementId')::uuid,(stage->>'studentId')::uuid,expected+1,stage->>'oldMark',mark_value,
   (stage->>'oldDebit')::integer,CASE WHEN mark_value='UNMARKED' THEN 0 ELSE 1 END,actor,operation,stage->>'correctionReason',checked);
  INSERT INTO public.package_session_entries(id,"revisionId","attendanceId","entitlementId","studentId",delta,"resultingDebit","createdAt")
  VALUES(entry_id,revision_id,record_id,(stage->>'entitlementId')::uuid,(stage->>'studentId')::uuid,delta,CASE WHEN mark_value='UNMARKED' THEN 0 ELSE 1 END,checked);
  UPDATE public.package_entitlements SET "usedSessions"="usedSessions"+delta WHERE id=(stage->>'entitlementId')::uuid RETURNING "usedSessions" INTO used;
  IF stage->>'oldMark'='ABSENT' AND mark_value<>'ABSENT' THEN
   UPDATE public.absence_requests SET "supersededAt"=checked WHERE "attendanceId"=record_id AND "supersededAt" IS NULL;
   SELECT * INTO credit FROM public.medical_carry_credits WHERE "attendanceId"=record_id FOR UPDATE;
   IF credit.id IS NOT NULL AND credit.state='AVAILABLE' THEN
    credit_revision:=gen_random_uuid();
    UPDATE public.medical_carry_credits SET state='VOID',version=version+1,"updatedAt"=checked WHERE id=credit.id;
    INSERT INTO public.medical_credit_revisions(id,"creditId","attendanceId","studentId","entitlementId","episodeId","sourceDecisionId",version,action,"operationId","actorId","createdAt")
    VALUES(credit_revision,credit.id,record_id,credit."studentId",credit."entitlementId",credit."episodeId",credit."sourceDecisionId",credit.version+1,'VOID',operation,actor,checked);
   END IF;
  END IF;
  SELECT count(*)::integer INTO reserved FROM public.session_assignments x JOIN public.group_training_sessions y ON y.id=x."sessionId"
   WHERE x."entitlementId"=(stage->>'entitlementId')::uuid AND x.state='ACTIVE' AND
    (y.state='PUBLISHED' OR (y.state='DRAFT' AND y."startsAt">checked)) AND NOT EXISTS(SELECT 1 FROM public.attendance_records r WHERE r."assignmentId"=x.id AND r.debit=1);
  outputs:=outputs||jsonb_build_array(jsonb_build_object('assignmentId',stage->>'assignmentId','attendanceId',record_id,'revisionId',revision_id,'entryId',entry_id,
   'version',expected+1,'mark',stage->>'mark','debitDelta',delta,'balance',jsonb_build_object('totalSessions',10,'usedSessions',used,'remainingSessions',10-used,'unconsumedReservations',reserved),
   'medicalCreditState',(SELECT CASE WHEN c.state='AVAILABLE' THEN 'Available' ELSE 'Void' END FROM public.medical_carry_credits c WHERE c."attendanceId"=record_id),
   'medicalCreditRevisionId',credit_revision));
 END LOOP;
 result:=jsonb_build_object('operationId',operation,'sessionId',s.id,'sessionVersion',s.version,'changes',outputs);
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 PERFORM public.oak_attendance_audit(s.id,digest);
 INSERT INTO public.attendance_operations("operationId","actorId","sessionId","requestHash",receipt,"createdAt") VALUES(operation,actor,s.id,digest,result,checked);
 RETURN QUERY SELECT 'OK'::text,result;
END $fn$;

CREATE FUNCTION public.oak_attendance_operation(p_operation UUID) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); result JSONB;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 SELECT o.receipt INTO result FROM public.attendance_operations o WHERE o."operationId"=p_operation AND o."actorId"=actor;
 RETURN result;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_attendance_audit(UUID,TEXT),public.oak_attendance_mark(UUID,JSONB),public.oak_attendance_operation(UUID) FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_attendance_audit(UUID,TEXT),public.oak_attendance_mark(UUID,JSONB),public.oak_attendance_operation(UUID) FROM %I',r);
  END IF;
 END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION public.oak_attendance_mark(UUID,JSONB),public.oak_attendance_operation(UUID) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
-- Scheduling budget replacements retain all historical weekly/fixed/seat counts.
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
CREATE OR REPLACE FUNCTION public.oak_schedule_candidate(p_student UUID,p_start TIMESTAMPTZ,p_end TIMESTAMPTZ,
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
 SELECT count(*) FILTER(WHERE NOT EXISTS(SELECT 1 FROM public.attendance_records ar WHERE ar."assignmentId"=a.id AND ar.debit=1))::integer,count(*) FILTER(WHERE s."startsAt">=week_start AND s."startsAt"<week_end)::integer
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

CREATE OR REPLACE FUNCTION public.oak_schedule_recommendation_inputs(p_student UUID,p_week DATE)
RETURNS TABLE(outcome TEXT,details JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); source RECORD; checked TIMESTAMPTZ(3):=clock_timestamp();
 begins TIMESTAMPTZ; ends TIMESTAMPTZ; reserved INTEGER; weekly INTEGER; fixed_count INTEGER; needed INTEGER;
 s public.group_training_sessions; is_fixed BOOLEAN; count_seats INTEGER; eligible JSONB; valid_resources BOOLEAN;
 slots JSONB:='[]'; candidates INTEGER;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_student IS NULL OR p_week IS NULL OR NOT isfinite(p_week) OR extract(isodow FROM p_week)<>1 OR extract(year FROM p_week) NOT BETWEEN 1900 AND 9998 THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 begins:=p_week::timestamp AT TIME ZONE 'Asia/Manila'; ends:=(p_week+7)::timestamp AT TIME ZONE 'Asia/Manila';
 SELECT g.id AS grant_id,g."startsAt",g."endsAt",g."totalSessions",g."usedSessions",c.frequency,c."studentType",c.program
 INTO source FROM public.users u JOIN public.student_enrollments e ON e."userId"=u.id
 JOIN public.package_entitlements g ON g."enrollmentId"=e.id AND g."userId"=u.id
 JOIN public.enrollment_payments pay ON pay.id=e."paymentId" AND pay."userId"=u.id AND pay.status='CONFIRMED'
 JOIN public.enrollment_checkouts c ON c.id=pay."checkoutId" AND c."userId"=u.id AND c."applicationId"=e."applicationId"
 WHERE u.id=p_student AND u.role='STUDENT' AND u.status='ACTIVE' AND u."emailVerifiedAt" IS NOT NULL;
 IF source.grant_id IS NULL OR source.frequency NOT IN(2,3) THEN RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN; END IF;
 SELECT count(*) FILTER(WHERE NOT EXISTS(SELECT 1 FROM public.attendance_records ar WHERE ar."assignmentId"=a.id AND ar.debit=1))::integer,count(*) FILTER(WHERE x."startsAt">=begins AND x."startsAt"<ends)::integer,
 count(*) FILTER(WHERE x.state='PUBLISHED' AND a."publishedAt" IS NOT NULL AND x."startsAt">=begins AND x."startsAt"<ends)::integer
 INTO reserved,weekly,fixed_count FROM public.session_assignments a JOIN public.group_training_sessions x ON x.id=a."sessionId"
 WHERE a."studentId"=p_student AND a."entitlementId"=source.grant_id AND a.state='ACTIVE'
 AND (x.state='PUBLISHED' OR (x.state='DRAFT' AND x."startsAt">checked));
 IF weekly>source.frequency OR fixed_count>source.frequency THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 needed:=source.frequency-fixed_count;
 -- Draft holds consume quota/budget but cannot be proposed as confirmed Published classes.
 IF needed>source.frequency-weekly OR needed>source."totalSessions"-source."usedSessions"-reserved THEN RETURN QUERY SELECT 'NO_FEASIBLE'::text,NULL::jsonb; RETURN; END IF;
 SELECT count(*)::integer INTO candidates FROM public.group_training_sessions x WHERE x.state='PUBLISHED' AND x."startsAt">=begins AND x."startsAt"<ends
 AND ((needed>0 AND x."startsAt">checked) OR EXISTS(SELECT 1 FROM public.session_assignments a WHERE a."sessionId"=x.id AND a."studentId"=p_student AND a.state='ACTIVE' AND a."publishedAt" IS NOT NULL AND a."entitlementId"=source.grant_id));
 -- Refuse an oversized set rather than silently optimizing a truncated subset.
 IF candidates>5000 THEN RETURN QUERY SELECT 'LIMIT'::text,NULL::jsonb; RETURN; END IF;
 FOR s IN SELECT x.* FROM public.group_training_sessions x WHERE x.state='PUBLISHED' AND x."startsAt">=begins AND x."startsAt"<ends
 AND ((needed>0 AND x."startsAt">checked) OR EXISTS(SELECT 1 FROM public.session_assignments a WHERE a."sessionId"=x.id AND a."studentId"=p_student AND a.state='ACTIVE' AND a."publishedAt" IS NOT NULL AND a."entitlementId"=source.grant_id)) ORDER BY x."startsAt",x.id LOOP
  is_fixed:=EXISTS(SELECT 1 FROM public.session_assignments a WHERE a."sessionId"=s.id AND a."studentId"=p_student AND a.state='ACTIVE' AND a."publishedAt" IS NOT NULL AND a."entitlementId"=source.grant_id);
  IF s."startsAt"<source."startsAt" OR s."endsAt">source."endsAt" OR s."studentType"<>source."studentType" OR s.program IS DISTINCT FROM source.program THEN
   IF is_fixed THEN RETURN QUERY SELECT 'NO_FEASIBLE'::text,NULL::jsonb; RETURN; ELSE CONTINUE; END IF;
  END IF;
  -- Past/ongoing fixed assignments are retained as history/quota, never called attendance.
  IF s."startsAt">checked THEN
   SELECT count(*)::integer INTO count_seats FROM public.session_assignments a WHERE a."sessionId"=s.id AND a.state='ACTIVE';
   SELECT EXISTS(SELECT 1 FROM public.scheduling_coaches c WHERE c.id=s."coachId" AND c.active)
    AND EXISTS(SELECT 1 FROM public.training_areas a WHERE a.id=s."areaId" AND a.active)
    AND NOT EXISTS(SELECT 1 FROM public.session_assignments a WHERE a."sessionId"=s.id AND a.state='ACTIVE' AND a."publishedAt" IS NULL)
    AND EXISTS(SELECT 1 FROM public.scheduling_age_bands b WHERE b.id=s."ageBandId" AND b."policyVersion"=s."ageBandVersion")
    AND EXISTS(SELECT 1 FROM public.scheduling_availability w WHERE w."coachId"=s."coachId" AND w."startsAt"<=s."startsAt" AND w."endsAt">=s."endsAt")
    AND EXISTS(SELECT 1 FROM public.scheduling_availability w WHERE w."areaId"=s."areaId" AND w."startsAt"<=s."startsAt" AND w."endsAt">=s."endsAt")
    AND NOT EXISTS(SELECT 1 FROM public.group_training_sessions x WHERE x.id<>s.id AND (x."coachId"=s."coachId" OR x."areaId"=s."areaId")
      AND (x.state='PUBLISHED' OR (x.state='DRAFT' AND x."startsAt">checked)) AND x."startsAt"<s."endsAt" AND x."endsAt">s."startsAt")
    INTO valid_resources;
   IF NOT valid_resources OR count_seats<3 OR count_seats>s.capacity OR (NOT is_fixed AND count_seats>=s.capacity) THEN
    IF is_fixed THEN RETURN QUERY SELECT 'NO_FEASIBLE'::text,NULL::jsonb; RETURN; ELSE CONTINUE; END IF;
   END IF;
   eligible:=public.oak_schedule_candidate(p_student,s."startsAt",s."endsAt",s."ageBandId",s."studentType",s.program,s.id,checked);
   IF (eligible->>'eligible')::boolean IS DISTINCT FROM true OR (eligible->>'entitlementId')::uuid IS DISTINCT FROM source.grant_id THEN
    IF is_fixed THEN RETURN QUERY SELECT 'NO_FEASIBLE'::text,NULL::jsonb; RETURN; ELSE CONTINUE; END IF;
   END IF;
  END IF;
  slots:=slots||jsonb_build_array(jsonb_build_object('id',s.id,'version',s.version,'fixed',is_fixed,'weight',2,
   'startsAt',to_char(s."startsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'endsAt',to_char(s."endsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'trainingKind',CASE WHEN s."studentType"='NEW_WHITE_BELT' THEN 'module-1-group' ELSE 'experienced-group' END,'program',s.program,
   'coachName',s."displaySnapshot"->>'coachName','areaName',s."displaySnapshot"->>'areaName'));
 END LOOP;
 RETURN QUERY SELECT 'OK'::text,jsonb_build_object('studentId',p_student,'weekStart',to_char(p_week,'YYYY-MM-DD'),'targetCount',source.frequency,
  'retrievedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'slots',slots);
END $fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
COMMIT;
