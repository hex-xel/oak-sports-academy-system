-- Extend the existing session/assignment/attendance ledger; private scheduling remains closed at this checkpoint.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
ALTER TABLE public.group_training_sessions ADD COLUMN "classType" VARCHAR(5) NOT NULL DEFAULT 'GROUP';
ALTER TABLE public.group_training_sessions DROP CONSTRAINT group_training_sessions_capacity_check;
ALTER TABLE public.group_training_sessions ADD CONSTRAINT scheduling_class_capacity CHECK(
 ("classType"='GROUP' AND capacity BETWEEN 3 AND 10) OR
 ("classType"='ELITE' AND "studentType"='EXPERIENCED' AND capacity=1)),
 ADD CONSTRAINT elite_schedule_rollout_closed CHECK("classType"='GROUP');
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
CREATE FUNCTION public.oak_schedule_typed_candidate(p_student UUID,p_start TIMESTAMPTZ,p_end TIMESTAMPTZ,
 p_band UUID,p_type public."RegistrationStudentType",p_program TEXT,p_session UUID,p_now TIMESTAMPTZ,p_class TEXT)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE source RECORD; band public.scheduling_age_bands; years INTEGER; reserved INTEGER; weekly INTEGER;
 week_start TIMESTAMPTZ; week_end TIMESTAMPTZ; issue TEXT;
BEGIN
 IF p_type IS NULL OR p_class IS NULL OR p_class NOT IN('GROUP','ELITE') OR (p_class='ELITE' AND p_type IS DISTINCT FROM 'EXPERIENCED'::public."RegistrationStudentType") THEN RETURN jsonb_build_object('eligible',false,'reason','TRAINING_TYPE'); END IF;
 IF p_start IS NULL OR p_end IS NULL OR p_now IS NULL OR NOT isfinite(p_start) OR NOT isfinite(p_end) OR NOT isfinite(p_now) OR p_end<=p_start OR mod(extract(epoch FROM p_end-p_start),60)<>0 THEN RETURN jsonb_build_object('eligible',false,'reason','PAID_VALIDITY'); END IF;
 SELECT paid.*,p."dateOfBirth",u.status,u.role,u."emailVerifiedAt" INTO source
 FROM public.oak_schedule_paid_source(p_student) paid JOIN public.users u ON u.id=paid."userId"
 JOIN public.student_profiles p ON p."applicationId"=paid."applicationId" WHERE u.id=p_student;
 SELECT b.* INTO band FROM public.scheduling_age_bands b WHERE b.id=p_band;
 IF source.grant_id IS NULL OR source.role<>'STUDENT' OR source.status<>'ACTIVE' OR source."emailVerifiedAt" IS NULL THEN issue:='PAID_VALIDITY';
 ELSIF p_start<source."startsAt" OR p_end>source."endsAt" THEN issue:='PAID_VALIDITY';
 ELSIF source."classMinutes"<>(CASE WHEN p_class='ELITE' THEN 60 ELSE 90 END) THEN issue:='TRAINING_TYPE';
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
 SELECT count(*) FILTER(WHERE a."entitlementId"=source.grant_id AND NOT EXISTS(SELECT 1 FROM public.attendance_records ar WHERE ar."assignmentId"=a.id AND ar.debit=1))::integer,count(*) FILTER(WHERE s."startsAt">=week_start AND s."startsAt"<week_end)::integer
 INTO reserved,weekly FROM public.session_assignments a JOIN public.group_training_sessions s ON s.id=a."sessionId"
 WHERE a."studentId"=p_student AND a.state='ACTIVE'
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
REVOKE ALL ON FUNCTION public.oak_schedule_typed_candidate(UUID,TIMESTAMPTZ,TIMESTAMPTZ,UUID,public."RegistrationStudentType",TEXT,UUID,TIMESTAMPTZ,TEXT) FROM PUBLIC,oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
DO $acl$ DECLARE principal TEXT; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_schedule_typed_candidate(UUID,TIMESTAMPTZ,TIMESTAMPTZ,UUID,public."RegistrationStudentType",TEXT,UUID,TIMESTAMPTZ,TEXT) FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;


