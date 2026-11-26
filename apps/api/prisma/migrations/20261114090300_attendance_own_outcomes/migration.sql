-- T020: own historical explanation links/current credit only; no accounting mutation.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;
CREATE OR REPLACE FUNCTION public.oak_attendance_own_rows(p_student UUID,p_from DATE,p_to DATE,p_now TIMESTAMPTZ)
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
   'previousRequestId',(SELECT old.id FROM public.absence_requests old WHERE old."studentId"=p_student AND old."attendanceId"=r.id AND old."supersededAt" IS NOT NULL ORDER BY old."createdAt" DESC,old.id DESC LIMIT 1),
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
CREATE OR REPLACE FUNCTION public.oak_attendance_student_request(p_request UUID,p_cursor UUID,p_limit INTEGER)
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
  'medicalCreditState',(SELECT CASE c.state WHEN 'AVAILABLE' THEN 'Available' ELSE 'Void' END FROM public.medical_carry_credits c WHERE c."attendanceId"=r.id AND c."studentId"=actor),
  'request',public.oak_attendance_request_projection(q),'history',items,'nextCursor',next_value);
END $fn$;
-- CREATE OR REPLACE preserves the reviewed function owners and ACLs.
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
COMMIT;
