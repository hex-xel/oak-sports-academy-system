-- T008: own current paid projection; no activation, assignment or credit mutation.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_current_paid_package() RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); result JSONB;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 SELECT jsonb_build_object('id',g.id,'totalSessions',g."totalSessions",'usedSessions',g."usedSessions",
  'startsAt',to_char(g."startsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'endsAt',to_char(g."endsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'offerCode',c."offerCode",'studentType',c."studentType",'amountDueCentavos',c."amountDueCentavos",
  'includesUniform',c."includesUniform",'paidSessions',c."paidSessions",'bonusSessions',c."bonusSessions",
  'classMinutes',c."classMinutes",'frequency',c.frequency,'availability',c.availability,'program',c.program)
 INTO result FROM public.enrollment_current_package ptr
 JOIN public.package_entitlements g ON g.id=ptr."entitlementId" AND g."enrollmentId"=ptr."enrollmentId" AND g."userId"=actor AND g."cycleNumber"=ptr."cycleNumber"
 JOIN public.student_enrollments e ON e.id=ptr."enrollmentId" AND e."userId"=actor
 JOIN public.registration_applications app ON app.id=e."applicationId" AND app."userId"=actor AND app.stage='SUBMITTED' AND app.status IN('APPROVED','ENROLLED')
 LEFT JOIN public.renewal_activations a ON a."successorId"=g.id AND a."enrollmentId"=e.id AND a."userId"=actor
 JOIN public.enrollment_payments pay ON pay.id=CASE WHEN g.kind='FIRST' THEN e."paymentId" ELSE a."paymentId" END
  AND pay."userId"=actor AND pay.status='CONFIRMED' AND pay.purpose=g.kind
 JOIN public.enrollment_checkouts c ON c.id=pay."checkoutId" AND c."userId"=actor AND c.purpose=g.kind
 WHERE ptr."userId"=actor;
 RETURN result;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_current_paid_package() FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_current_paid_package() TO oak_runtime,oak_attendance_owner;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;
CREATE OR REPLACE FUNCTION public.oak_attendance_student_summary(p_from DATE,p_to DATE)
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
 -- Summary follows current authority; history remains assignment-bound.
 SELECT x.* INTO g FROM public.package_entitlements x
 WHERE x."userId"=actor AND x.id=(public.oak_current_paid_package()->>'id')::uuid;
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
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_current_paid_package() FROM %I',r);
  END IF;
 END LOOP;
END $acl$;
COMMIT;
