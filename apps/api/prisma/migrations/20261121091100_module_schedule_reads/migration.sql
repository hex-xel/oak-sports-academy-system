-- T018: preserve explicit module/private identity in attendance reads; accounting and ACLs are unchanged.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;
CREATE OR REPLACE FUNCTION public.oak_attendance_session_summary(s public.group_training_sessions,p_now TIMESTAMPTZ) RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT jsonb_build_object('id',s.id,'version',s.version,'status','Published',
  'startsAt',to_char(s."startsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'endsAt',to_char(s."endsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'timezone','Asia/Manila',
  'trainingKind',CASE WHEN s."classType"='ELITE' THEN 'experienced-elite' WHEN s.module=2 THEN 'module-2-group' WHEN s."studentType"='NEW_WHITE_BELT' THEN 'module-1-group' ELSE 'experienced-group' END,'program',s.program,
  'coachName',s."displaySnapshot"->>'coachName','areaName',s."displaySnapshot"->>'areaName','canMark',s."startsAt"<=p_now,
  'counts',(SELECT jsonb_build_object('total',count(*),'present',count(*) FILTER(WHERE r.mark='PRESENT'),
    'absent',count(*) FILTER(WHERE r.mark='ABSENT'),'unmarked',count(*) FILTER(WHERE r.id IS NULL OR r.mark='UNMARKED'))
   FROM public.session_assignments a LEFT JOIN public.attendance_records r ON r."assignmentId"=a.id
   WHERE a."sessionId"=s.id AND a.state='ACTIVE' AND a."publishedAt" IS NOT NULL))
$fn$;
CREATE OR REPLACE FUNCTION public.oak_attendance_own_rows(p_student UUID,p_from DATE,p_to DATE,p_now TIMESTAMPTZ)
RETURNS TABLE(assignment_id UUID,session_id UUID,starts_at TIMESTAMPTZ,mark_value TEXT,payload JSONB)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT a.id,s.id,s."startsAt",CASE r.mark WHEN 'PRESENT' THEN 'present' WHEN 'ABSENT' THEN 'absent' ELSE 'unmarked' END,
  jsonb_build_object('assignmentId',a.id,'sessionId',s.id,
   'startsAt',to_char(s."startsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'endsAt',to_char(s."endsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'timezone','Asia/Manila',
   'trainingKind',CASE WHEN s."classType"='ELITE' THEN 'experienced-elite' WHEN s.module=2 THEN 'module-2-group' WHEN s."studentType"='NEW_WHITE_BELT' THEN 'module-1-group' ELSE 'experienced-group' END,
   'program',s.program,'coachName',s."displaySnapshot"->>'coachName','areaName',s."displaySnapshot"->>'areaName',
   'attendanceId',r.id,'attendanceVersion',coalesce(r.version,0),
   'mark',CASE r.mark WHEN 'PRESENT' THEN 'Present' WHEN 'ABSENT' THEN 'Absent' ELSE 'Unmarked' END,
   'request',(SELECT jsonb_build_object('id',q.id,'version',q.version,
     'state',CASE q.state WHEN 'PENDING' THEN 'Pending' WHEN 'APPROVED' THEN 'Approved' ELSE 'Rejected' END)
    FROM public.absence_requests q WHERE q."studentId"=p_student AND q."attendanceId"=r.id
     AND q."episodeId"=r."absenceEpisodeId" AND q."supersededAt" IS NULL ORDER BY q.version DESC,q.id DESC LIMIT 1),
   'previousRequestId',(SELECT old.id FROM public.absence_requests old WHERE old."studentId"=p_student AND old."attendanceId"=r.id AND old."supersededAt" IS NOT NULL ORDER BY old."createdAt" DESC,old.id DESC LIMIT 1),
   'medicalCreditState',(SELECT CASE c.state WHEN 'AVAILABLE' THEN 'Available' WHEN 'REDEEMED' THEN 'Redeemed' ELSE 'Void' END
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
CREATE OR REPLACE FUNCTION public.oak_attendance_student_notifications(p_cursor UUID,p_limit INTEGER)
RETURNS TABLE(outcome TEXT,payload JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); anchor public.absence_decisions;
 checked TIMESTAMPTZ(3):=statement_timestamp(); items JSONB; next_id UUID;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 IF p_cursor IS NOT NULL THEN
  SELECT * INTO anchor FROM public.absence_decisions WHERE id=p_cursor AND "studentId"=actor;
  IF anchor.id IS NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 END IF;
 WITH selected AS (
  SELECT d.*,s."startsAt",s."studentType",s."classType",s.module,s.program,
   (q."supersededAt" IS NOT NULL OR r."absenceEpisodeId" IS DISTINCT FROM d."episodeId" OR r.mark<>'ABSENT' OR EXISTS(
    SELECT 1 FROM public.absence_requests newer WHERE newer."studentId"=actor
     AND newer."attendanceId"=q."attendanceId" AND newer."episodeId"=q."episodeId"
     AND newer.version>q.version)) AS historical
  FROM public.absence_decisions d
  JOIN public.absence_requests q ON q.id=d."requestId" AND q."studentId"=actor
  JOIN public.attendance_records r ON r.id=d."attendanceId" AND r."studentId"=actor
  JOIN public.group_training_sessions s ON s.id=r."sessionId"
  WHERE d."studentId"=actor AND (p_cursor IS NULL OR (d."createdAt",d.id)<(anchor."createdAt",anchor.id))
  ORDER BY d."createdAt" DESC,d.id DESC LIMIT p_limit+1
 ), visible AS (SELECT * FROM selected ORDER BY "createdAt" DESC,id DESC LIMIT p_limit)
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'requestId',"requestId",'attendanceId',"attendanceId",
  'createdAt',to_char("createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'startsAt',to_char("startsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'trainingKind',CASE WHEN "classType"='ELITE' THEN 'experienced-elite' WHEN module=2 THEN 'module-2-group' WHEN "studentType"='NEW_WHITE_BELT' THEN 'module-1-group' ELSE 'experienced-group' END,
  'program',program,'decision',CASE decision WHEN 'APPROVE_MEDICAL' THEN 'ApproveMedical' ELSE 'Reject' END,
  'reason',reason,'historical',historical)
  ORDER BY "createdAt" DESC,id DESC),'[]'::jsonb),
  CASE WHEN (SELECT count(*) FROM selected)>p_limit THEN
   (SELECT id FROM visible ORDER BY "createdAt",id LIMIT 1) ELSE NULL END
 INTO items,next_id FROM visible;
 RETURN QUERY SELECT 'OK'::text,jsonb_build_object('studentId',actor,
  'retrievedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'items',items,'nextCursor',next_id);
END $fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
COMMIT;
