-- T020: bounded SELECT-only Admin recommendation inputs; no reservation or event writes.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
CREATE FUNCTION public.oak_schedule_recommendation_inputs(p_student UUID,p_week DATE)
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
 SELECT count(*)::integer,count(*) FILTER(WHERE x."startsAt">=begins AND x."startsAt"<ends)::integer,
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
REVOKE ALL ON FUNCTION public.oak_schedule_recommendation_inputs(UUID,DATE) FROM PUBLIC,oak_runtime;
DO $secure$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_schedule_recommendation_inputs(UUID,DATE) FROM %I',r); END IF;
 END LOOP;
END $secure$;
GRANT EXECUTE ON FUNCTION public.oak_schedule_recommendation_inputs(UUID,DATE) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
COMMIT;
