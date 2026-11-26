-- T008: bounded Admin date/class/ended-roster reads only; no public table grants.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
GRANT SELECT("displayName") ON public.users TO oak_attendance_owner;
GRANT SELECT("applicationId","firstName",surname) ON public.student_profiles TO oak_attendance_owner;
CREATE POLICY attendance_profile_name_read ON public.student_profiles FOR SELECT TO oak_attendance_owner USING(true);
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;

CREATE FUNCTION public.oak_attendance_session_summary(s public.group_training_sessions,p_now TIMESTAMPTZ) RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT jsonb_build_object('id',s.id,'version',s.version,'status','Published',
  'startsAt',to_char(s."startsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'endsAt',to_char(s."endsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'timezone','Asia/Manila',
  'trainingKind',CASE WHEN s."studentType"='NEW_WHITE_BELT' THEN 'module-1-group' ELSE 'experienced-group' END,'program',s.program,
  'coachName',s."displaySnapshot"->>'coachName','areaName',s."displaySnapshot"->>'areaName','canMark',s."endsAt"<=p_now,
  'counts',(SELECT jsonb_build_object('total',count(*),'present',count(*) FILTER(WHERE r.mark='PRESENT'),
    'absent',count(*) FILTER(WHERE r.mark='ABSENT'),'unmarked',count(*) FILTER(WHERE r.id IS NULL OR r.mark='UNMARKED'))
   FROM public.session_assignments a LEFT JOIN public.attendance_records r ON r."assignmentId"=a.id
   WHERE a."sessionId"=s.id AND a.state='ACTIVE' AND a."publishedAt" IS NOT NULL))
$fn$;

CREATE FUNCTION public.oak_attendance_sessions(p_day DATE,p_cursor UUID,p_cursor_start TIMESTAMPTZ,p_limit INTEGER)
RETURNS TABLE(outcome TEXT,payload JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); checked TIMESTAMPTZ(3):=clock_timestamp(); begins TIMESTAMPTZ; ends TIMESTAMPTZ;
 s public.group_training_sessions; items JSONB:='[]'; cursor_value JSONB:=NULL; previous_row JSONB;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_day IS NULL OR NOT isfinite(p_day) OR extract(year FROM p_day) NOT BETWEEN 1900 AND 9998 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR
  (p_cursor IS NULL)<>(p_cursor_start IS NULL) THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 begins:=p_day::timestamp AT TIME ZONE 'Asia/Manila'; ends:=(p_day+1)::timestamp AT TIME ZONE 'Asia/Manila';
 IF p_cursor IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.group_training_sessions x WHERE x.id=p_cursor AND x."startsAt"=p_cursor_start
  AND x."startsAt">=begins AND x."startsAt"<ends AND x.state='PUBLISHED' AND x."publishedAt" IS NOT NULL) THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN;
 END IF;
 FOR s IN SELECT x.* FROM public.group_training_sessions x WHERE x.state='PUBLISHED' AND x."publishedAt" IS NOT NULL
  AND x."startsAt">=begins AND x."startsAt"<ends AND (p_cursor IS NULL OR (x."startsAt",x.id)>(p_cursor_start,p_cursor))
  ORDER BY x."startsAt",x.id LIMIT p_limit+1 LOOP
  IF jsonb_array_length(items)=p_limit THEN
   cursor_value:=jsonb_build_object('date',to_char(p_day,'YYYY-MM-DD'),'id',previous_row->>'id','startsAt',previous_row->>'startsAt'); EXIT;
  END IF;
  previous_row:=public.oak_attendance_session_summary(s,checked); items:=items||jsonb_build_array(previous_row);
 END LOOP;
 RETURN QUERY SELECT 'OK'::text,jsonb_build_object('date',to_char(p_day,'YYYY-MM-DD'),'timezone','Asia/Manila',
  'retrievedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'items',items,'cursor',cursor_value);
END $fn$;

CREATE FUNCTION public.oak_attendance_session(p_session UUID)
RETURNS TABLE(outcome TEXT,payload JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); checked TIMESTAMPTZ(3):=clock_timestamp(); s public.group_training_sessions;
 a public.session_assignments; g public.package_entitlements; r public.attendance_records; items JSONB:='[]'; name_value TEXT; reserved INTEGER;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 SELECT * INTO s FROM public.group_training_sessions WHERE id=p_session AND state='PUBLISHED' AND "publishedAt" IS NOT NULL;
 IF s.id IS NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 IF s."endsAt">checked THEN RETURN QUERY SELECT 'NOT_ENDED'::text,NULL::jsonb; RETURN; END IF;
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

REVOKE ALL ON FUNCTION public.oak_attendance_session_summary(public.group_training_sessions,TIMESTAMPTZ),public.oak_attendance_sessions(DATE,UUID,TIMESTAMPTZ,INTEGER),public.oak_attendance_session(UUID) FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_attendance_session_summary(public.group_training_sessions,TIMESTAMPTZ),public.oak_attendance_sessions(DATE,UUID,TIMESTAMPTZ,INTEGER),public.oak_attendance_session(UUID) FROM %I',r);
  END IF;
 END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION public.oak_attendance_sessions(DATE,UUID,TIMESTAMPTZ,INTEGER),public.oak_attendance_session(UUID) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
COMMIT;
