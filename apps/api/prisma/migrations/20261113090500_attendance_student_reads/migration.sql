-- T013: session-derived Student reads only. No medical writes or direct table grants.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;

-- Private projection shared by range counts and history. Only the checked Student
-- functions below choose p_student; runtime/platform roles cannot execute helpers.
CREATE FUNCTION public.oak_attendance_own_rows(p_student UUID,p_from DATE,p_to DATE,p_now TIMESTAMPTZ)
RETURNS TABLE(assignment_id UUID,session_id UUID,starts_at TIMESTAMPTZ,mark_value TEXT,payload JSONB)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT a.id,s.id,s."startsAt",CASE r.mark WHEN 'PRESENT' THEN 'present' WHEN 'ABSENT' THEN 'absent' ELSE 'unmarked' END,
  jsonb_build_object('assignmentId',a.id,'sessionId',s.id,
   'startsAt',to_char(s."startsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'endsAt',to_char(s."endsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'timezone','Asia/Manila',
   'trainingKind',CASE s."studentType" WHEN 'NEW_WHITE_BELT' THEN 'module-1-group' ELSE 'experienced-group' END,
   'program',s.program,'coachName',s."displaySnapshot"->>'coachName','areaName',s."displaySnapshot"->>'areaName',
   'attendanceId',r.id,'attendanceVersion',coalesce(r.version,0),
   'mark',CASE r.mark WHEN 'PRESENT' THEN 'Present' WHEN 'ABSENT' THEN 'Absent' ELSE 'Unmarked' END,
   'request',(SELECT jsonb_build_object('id',q.id,'version',q.version,
     'state',CASE q.state WHEN 'PENDING' THEN 'Pending' WHEN 'APPROVED' THEN 'Approved' ELSE 'Rejected' END)
    FROM public.absence_requests q WHERE q."studentId"=p_student AND q."attendanceId"=r.id
     AND q."episodeId"=r."absenceEpisodeId" AND q."supersededAt" IS NULL ORDER BY q.version DESC,q.id DESC LIMIT 1),
   'medicalCreditState',(SELECT CASE c.state WHEN 'AVAILABLE' THEN 'Available' ELSE 'Void' END
     FROM public.medical_carry_credits c WHERE c."attendanceId"=r.id AND c."studentId"=p_student))
 FROM public.session_assignments a JOIN public.group_training_sessions s ON s.id=a."sessionId"
 JOIN public.package_entitlements g ON g.id=a."entitlementId" AND g."userId"=a."studentId"
 JOIN public.student_enrollments e ON e.id=g."enrollmentId" AND e."userId"=g."userId"
 JOIN public.enrollment_payments p ON p.id=e."paymentId" AND p."userId"=e."userId" AND p.status='CONFIRMED'
 LEFT JOIN public.attendance_records r ON r."assignmentId"=a.id AND r."studentId"=p_student
 WHERE a."studentId"=p_student AND a.state='ACTIVE' AND a."publishedAt" IS NOT NULL
  AND s.state='PUBLISHED' AND s."publishedAt" IS NOT NULL AND s."startsAt"<=p_now
  AND s."startsAt">=p_from::timestamp AT TIME ZONE 'Asia/Manila'
  AND s."startsAt"<(p_to+1)::timestamp AT TIME ZONE 'Asia/Manila'
  AND s."startsAt">=g."startsAt" AND s."endsAt"<=g."endsAt"
$fn$;

CREATE FUNCTION public.oak_attendance_student_history(p_from DATE,p_to DATE,p_filter TEXT,p_cursor JSONB,p_limit INTEGER)
RETURNS TABLE(outcome TEXT,payload JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); checked TIMESTAMPTZ(3):=clock_timestamp(); item RECORD;
 cursor_id UUID; cursor_session UUID; cursor_start TIMESTAMPTZ; items JSONB:='[]'; last_row JSONB; next_value JSONB:=NULL;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF p_from IS NULL OR p_to IS NULL OR NOT isfinite(p_from) OR NOT isfinite(p_to)
  OR p_from<DATE '1900-01-01' OR p_to>DATE '9998-12-31' OR p_to-p_from NOT BETWEEN 0 AND 41
  OR p_filter IS NULL OR p_filter NOT IN('all','present','absent','unmarked') OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END IF;
 IF p_cursor IS NOT NULL THEN
  IF jsonb_typeof(p_cursor) IS DISTINCT FROM 'object' OR
   p_cursor-ARRAY['studentId','from','to','filter','assignmentId','sessionId','startsAt']<>'{}'::jsonb OR
   p_cursor->>'studentId' IS DISTINCT FROM actor::text OR p_cursor->>'from' IS DISTINCT FROM to_char(p_from,'YYYY-MM-DD') OR
   p_cursor->>'to' IS DISTINCT FROM to_char(p_to,'YYYY-MM-DD') OR p_cursor->>'filter' IS DISTINCT FROM p_filter OR
   jsonb_typeof(p_cursor->'assignmentId') IS DISTINCT FROM 'string' OR jsonb_typeof(p_cursor->'sessionId') IS DISTINCT FROM 'string' OR
   jsonb_typeof(p_cursor->'startsAt') IS DISTINCT FROM 'string' THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  BEGIN
   cursor_id:=(p_cursor->>'assignmentId')::uuid; cursor_session:=(p_cursor->>'sessionId')::uuid; cursor_start:=(p_cursor->>'startsAt')::timestamptz;
  EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format OR datetime_field_overflow THEN
   RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
  END;
  IF NOT EXISTS(SELECT 1 FROM public.oak_attendance_own_rows(actor,p_from,p_to,checked) x
   WHERE x.assignment_id=cursor_id AND x.session_id=cursor_session AND x.starts_at=cursor_start AND (p_filter='all' OR x.mark_value=p_filter)) THEN
   RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN;
  END IF;
 END IF;
 FOR item IN SELECT * FROM public.oak_attendance_own_rows(actor,p_from,p_to,checked) x
  WHERE (p_filter='all' OR x.mark_value=p_filter) AND (p_cursor IS NULL OR (x.starts_at,x.session_id,x.assignment_id)<(cursor_start,cursor_session,cursor_id))
  ORDER BY x.starts_at DESC,x.session_id DESC,x.assignment_id DESC LIMIT p_limit+1 LOOP
  IF jsonb_array_length(items)=p_limit THEN
   next_value:=jsonb_build_object('studentId',actor,'from',to_char(p_from,'YYYY-MM-DD'),'to',to_char(p_to,'YYYY-MM-DD'),
     'filter',p_filter,'assignmentId',last_row->>'assignmentId','sessionId',last_row->>'sessionId','startsAt',last_row->>'startsAt'); EXIT;
  END IF;
  items:=items||jsonb_build_array(item.payload); last_row:=item.payload;
 END LOOP;
 RETURN QUERY SELECT 'OK'::text,jsonb_build_object('studentId',actor,'from',to_char(p_from,'YYYY-MM-DD'),'to',to_char(p_to,'YYYY-MM-DD'),
  'filter',p_filter,'timezone','Asia/Manila','retrievedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'items',items,'cursor',next_value);
END $fn$;

CREATE FUNCTION public.oak_attendance_student_summary(p_from DATE,p_to DATE)
RETURNS TABLE(outcome TEXT,payload JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); checked TIMESTAMPTZ(3):=clock_timestamp(); g public.package_entitlements;
 present_count INTEGER; absent_count INTEGER; unmarked_count INTEGER; reserved INTEGER; credits INTEGER;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF p_from IS NULL OR p_to IS NULL OR NOT isfinite(p_from) OR NOT isfinite(p_to)
  OR p_from<DATE '1900-01-01' OR p_to>DATE '9998-12-31' OR p_to-p_from NOT BETWEEN 0 AND 41 THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 SELECT count(*) FILTER(WHERE x.mark_value='present')::integer,count(*) FILTER(WHERE x.mark_value='absent')::integer,
  count(*) FILTER(WHERE x.mark_value='unmarked')::integer INTO present_count,absent_count,unmarked_count
 FROM public.oak_attendance_own_rows(actor,p_from,p_to,checked) x;
 -- First enrollment is unique per Student. This is its current balance, including
 -- expired historical packages, not a fabricated renewal or a range subtotal.
 SELECT x.* INTO g FROM public.package_entitlements x JOIN public.student_enrollments e ON e.id=x."enrollmentId" AND e."userId"=actor
  JOIN public.enrollment_payments p ON p.id=e."paymentId" AND p."userId"=actor AND p.status='CONFIRMED' WHERE x."userId"=actor;
 SELECT count(*)::integer INTO reserved FROM public.session_assignments a JOIN public.group_training_sessions s ON s.id=a."sessionId"
  WHERE a."studentId"=actor AND a."entitlementId"=g.id AND a.state='ACTIVE' AND (s.state='PUBLISHED' OR (s.state='DRAFT' AND s."startsAt">checked))
  AND NOT EXISTS(SELECT 1 FROM public.attendance_records r WHERE r."assignmentId"=a.id AND r.debit=1);
 SELECT count(*)::integer INTO credits FROM public.medical_carry_credits WHERE "studentId"=actor AND state='AVAILABLE';
 RETURN QUERY SELECT 'OK'::text,jsonb_build_object('studentId',actor,'from',to_char(p_from,'YYYY-MM-DD'),'to',to_char(p_to,'YYYY-MM-DD'),
  'timezone','Asia/Manila','retrievedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'availability',CASE WHEN g.id IS NULL THEN 'not-enrolled' WHEN present_count+absent_count+unmarked_count=0 THEN 'no-records' ELSE 'records' END,
  'present',present_count,'absent',absent_count,'unmarked',unmarked_count,'markedCount',present_count+absent_count,
  'attendanceRate',CASE WHEN present_count+absent_count=0 THEN NULL ELSE round(100.0*present_count/(present_count+absent_count),2) END,
  'balance',CASE WHEN g.id IS NULL THEN NULL ELSE jsonb_build_object('totalSessions',g."totalSessions",'usedSessions',g."usedSessions",'remainingSessions',g."totalSessions"-g."usedSessions",'unconsumedReservations',reserved) END,
  'availableMedicalCredits',credits);
END $fn$;

CREATE FUNCTION public.oak_attendance_request_projection(q public.absence_requests) RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT jsonb_build_object('id',q.id,'version',q.version,'state',CASE q.state WHEN 'PENDING' THEN 'Pending' WHEN 'APPROVED' THEN 'Approved' ELSE 'Rejected' END,
  'explanation',q.explanation,'createdAt',to_char(q."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'supersededAt',CASE WHEN q."supersededAt" IS NULL THEN NULL ELSE to_char(q."supersededAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
  'evidence',(SELECT jsonb_build_object('id',e.id,'mimeType',e."mimeType",'byteSize',e."byteSize") FROM public.absence_evidence e
    WHERE e.id=q."evidenceId" AND e."studentId"=q."studentId" AND e."attendanceId"=q."attendanceId" AND e."episodeId"=q."episodeId" AND e.state='READY'),
  'decision',(SELECT jsonb_build_object('decision',CASE d.decision WHEN 'APPROVE_MEDICAL' THEN 'ApproveMedical' ELSE 'Reject' END,
    'reason',d.reason,'createdAt',to_char(d."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) FROM public.absence_decisions d
    WHERE d."requestId"=q.id AND d."studentId"=q."studentId" AND d."episodeId"=q."episodeId"))
$fn$;

CREATE FUNCTION public.oak_attendance_student_request(p_request UUID,p_cursor UUID,p_limit INTEGER)
RETURNS TABLE(outcome TEXT,payload JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); checked TIMESTAMPTZ(3):=clock_timestamp(); q public.absence_requests;
 r public.attendance_records; anchor public.absence_requests; item public.absence_requests; items JSONB:='[]'; last_id UUID; next_value UUID:=NULL;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF p_request IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 SELECT * INTO q FROM public.absence_requests WHERE id=p_request AND "studentId"=actor;
 IF q.id IS NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 SELECT * INTO r FROM public.attendance_records WHERE id=q."attendanceId" AND "studentId"=actor;
 IF r.id IS NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 IF p_cursor IS NOT NULL THEN
  SELECT * INTO anchor FROM public.absence_requests WHERE id=p_cursor AND "studentId"=actor AND "attendanceId"=q."attendanceId" AND "episodeId"=q."episodeId";
  IF anchor.id IS NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 END IF;
 FOR item IN SELECT * FROM public.absence_requests x WHERE x."studentId"=actor AND x."attendanceId"=q."attendanceId" AND x."episodeId"=q."episodeId"
  AND (p_cursor IS NULL OR (x.version,x.id)<(anchor.version,anchor.id)) ORDER BY x.version DESC,x.id DESC LIMIT p_limit+1 LOOP
  IF jsonb_array_length(items)=p_limit THEN next_value:=last_id; EXIT; END IF;
  items:=items||jsonb_build_array(public.oak_attendance_request_projection(item)); last_id:=item.id;
 END LOOP;
 RETURN QUERY SELECT 'OK'::text,jsonb_build_object('studentId',actor,'retrievedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'attendanceId',r.id,'attendanceVersion',r.version,'mark',CASE r.mark WHEN 'PRESENT' THEN 'Present' WHEN 'ABSENT' THEN 'Absent' ELSE 'Unmarked' END,
  'request',public.oak_attendance_request_projection(q),'history',items,'nextCursor',next_value);
END $fn$;

REVOKE ALL ON FUNCTION public.oak_attendance_own_rows(UUID,DATE,DATE,TIMESTAMPTZ),public.oak_attendance_request_projection(public.absence_requests),
 public.oak_attendance_student_history(DATE,DATE,TEXT,JSONB,INTEGER),public.oak_attendance_student_summary(DATE,DATE),public.oak_attendance_student_request(UUID,UUID,INTEGER) FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_attendance_own_rows(UUID,DATE,DATE,TIMESTAMPTZ),public.oak_attendance_request_projection(public.absence_requests),public.oak_attendance_student_history(DATE,DATE,TEXT,JSONB,INTEGER),public.oak_attendance_student_summary(DATE,DATE),public.oak_attendance_student_request(UUID,UUID,INTEGER) FROM %I',r);
  END IF;
 END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION public.oak_attendance_student_history(DATE,DATE,TEXT,JSONB,INTEGER),public.oak_attendance_student_summary(DATE,DATE),public.oak_attendance_student_request(UUID,UUID,INTEGER) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
COMMIT;
