-- Owner-approved T012 amendment: attendance opens at the recorded session start.
-- Replace only timing gates; retain actor checks, source locks, atomic accounting,
-- original-operation replay and the existing private owner/ACLs.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;

CREATE OR REPLACE FUNCTION public.oak_attendance_mark(p_session UUID,p_payload JSONB)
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
 IF s."startsAt">checked THEN RETURN QUERY SELECT 'NOT_STARTED'::text,NULL::jsonb; RETURN; END IF;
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

CREATE OR REPLACE FUNCTION public.oak_attendance_session_summary(s public.group_training_sessions,p_now TIMESTAMPTZ) RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT jsonb_build_object('id',s.id,'version',s.version,'status','Published',
  'startsAt',to_char(s."startsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'endsAt',to_char(s."endsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'timezone','Asia/Manila',
  'trainingKind',CASE WHEN s."studentType"='NEW_WHITE_BELT' THEN 'module-1-group' ELSE 'experienced-group' END,'program',s.program,
  'coachName',s."displaySnapshot"->>'coachName','areaName',s."displaySnapshot"->>'areaName','canMark',s."startsAt"<=p_now,
  'counts',(SELECT jsonb_build_object('total',count(*),'present',count(*) FILTER(WHERE r.mark='PRESENT'),
    'absent',count(*) FILTER(WHERE r.mark='ABSENT'),'unmarked',count(*) FILTER(WHERE r.id IS NULL OR r.mark='UNMARKED'))
   FROM public.session_assignments a LEFT JOIN public.attendance_records r ON r."assignmentId"=a.id
   WHERE a."sessionId"=s.id AND a.state='ACTIVE' AND a."publishedAt" IS NOT NULL))
$fn$;

CREATE OR REPLACE FUNCTION public.oak_attendance_session(p_session UUID)
RETURNS TABLE(outcome TEXT,payload JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); checked TIMESTAMPTZ(3):=clock_timestamp(); s public.group_training_sessions;
 a public.session_assignments; g public.package_entitlements; r public.attendance_records; items JSONB:='[]'; name_value TEXT; reserved INTEGER;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 SELECT * INTO s FROM public.group_training_sessions WHERE id=p_session AND state='PUBLISHED' AND "publishedAt" IS NOT NULL;
 IF s.id IS NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 IF s."startsAt">checked THEN RETURN QUERY SELECT 'NOT_STARTED'::text,NULL::jsonb; RETURN; END IF;
 FOR a IN SELECT x.* FROM public.session_assignments x WHERE x."sessionId"=s.id AND x.state='ACTIVE' AND x."publishedAt" IS NOT NULL ORDER BY x.id LIMIT 11 LOOP
  IF jsonb_array_length(items)=10 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  SELECT * INTO g FROM public.package_entitlements WHERE id=a."entitlementId" AND "userId"=a."studentId";
  IF g.id IS NULL OR s."startsAt"<g."startsAt" OR s."endsAt">g."endsAt" OR NOT EXISTS(
   SELECT 1 FROM public.student_enrollments e JOIN public.enrollment_payments p ON p.id=e."paymentId" AND p."userId"=e."userId"
   WHERE e.id=g."enrollmentId" AND e."userId"=g."userId" AND p.status='CONFIRMED') THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  SELECT coalesce(nullif(btrim(concat_ws(' ',p."firstName",p.surname)),''),nullif(btrim(u."displayName"),''),'Student') INTO name_value
   FROM public.users u JOIN public.student_enrollments e ON e."userId"=u.id
   LEFT JOIN public.student_profiles p ON p."applicationId"=e."applicationId" WHERE u.id=a."studentId";
  SELECT * INTO r FROM public.attendance_records WHERE "assignmentId"=a.id;
  SELECT count(*)::integer INTO reserved FROM public.session_assignments x JOIN public.group_training_sessions y ON y.id=x."sessionId"
   WHERE x."entitlementId"=g.id AND x.state='ACTIVE' AND (y.state='PUBLISHED' OR (y.state='DRAFT' AND y."startsAt">checked))
   AND NOT EXISTS(SELECT 1 FROM public.attendance_records z WHERE z."assignmentId"=x.id AND z.debit=1);
  items:=items||jsonb_build_array(jsonb_build_object('assignmentId',a.id,'studentId',a."studentId",'studentName',name_value,'entitlementId',g.id,
   'attendanceId',r.id,'attendanceVersion',coalesce(r.version,0),'mark',CASE WHEN r.mark='PRESENT' THEN 'Present' WHEN r.mark='ABSENT' THEN 'Absent' ELSE 'Unmarked' END,
   'balance',jsonb_build_object('totalSessions',g."totalSessions",'usedSessions',g."usedSessions",'remainingSessions',g."totalSessions"-g."usedSessions",'unconsumedReservations',reserved),
   'medicalCreditState',(SELECT CASE WHEN c.state='AVAILABLE' THEN 'Available' ELSE 'Void' END FROM public.medical_carry_credits c WHERE c."attendanceId"=r.id)));
 END LOOP;
 RETURN QUERY SELECT 'OK'::text,jsonb_build_object('retrievedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'session',public.oak_attendance_session_summary(s,checked),'roster',items);
END $fn$;

RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
COMMIT;
