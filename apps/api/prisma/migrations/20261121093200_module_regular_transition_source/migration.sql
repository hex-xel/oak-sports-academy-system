-- Private pathway source for a future Regular-only renewal quote. Not paid eligibility.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_regular_transition_source(p_student uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); source jsonb;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL
  AND (role='ADMIN' OR (role='STUDENT' AND id=p_student))) THEN
  RAISE EXCEPTION 'Authorized session required' USING ERRCODE='42501'; END IF;
 SELECT jsonb_build_object('studentId',p_student,'enrollmentId',e.id,'attemptId',a.id,'evaluationId',v.id,
  'choiceOperationId',choice."operationId",'choiceVersion',choice.version,'result',a.result,'destination','REGULAR') INTO source
 FROM public.module_checklist_attempts a
 JOIN public.module_checklist_appointments bound ON bound."attemptId"=a.id AND bound."studentId"=a."studentId" AND bound.module=3
 JOIN public.module_3_evaluations v ON v.id=bound."evaluationId" AND v."userId"=a."studentId"
 JOIN public.student_enrollments e ON e.id=v."enrollmentId" AND e."userId"=a."studentId"
 JOIN public.registration_applications registration ON registration.id=e."applicationId" AND registration."currentUserId"=p_student
 JOIN public.users u ON u.id=a."studentId"
 JOIN LATERAL(SELECT c.* FROM public.module_checklist_choices c WHERE c."attemptId"=a.id AND c."studentId"=p_student
  ORDER BY c.version DESC LIMIT 1) choice ON choice.choice='proceed'
 WHERE a."studentId"=p_student AND a.module=3 AND a.result IN('Passed','Needs improvement')
  AND v.result=CASE WHEN a.result='Passed' THEN 'Passed' ELSE 'Failed' END
  AND u.role='STUDENT' AND u.status='ACTIVE' AND u."emailVerifiedAt" IS NOT NULL
  AND registration.stage='SUBMITTED' AND registration.status IN('APPROVED','ENROLLED') AND registration."studentType"='NEW_WHITE_BELT'
  AND (SELECT count(*) FROM public.module_progress WHERE "enrollmentId"=e.id AND "userId"=p_student AND module IN(1,2) AND state='COMPLETED')=2
  AND NOT EXISTS(SELECT 1 FROM public.module_3_evaluations newer WHERE newer."userId"=p_student AND newer.attempt>v.attempt)
  AND NOT EXISTS(SELECT 1 FROM public.module_checklist_attempts newer WHERE newer."studentId"=p_student
   AND (newer."recordedAt",newer.id)>(a."recordedAt",a.id));
 RETURN source;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_regular_transition_source(uuid) FROM PUBLIC,oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE principal text; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_regular_transition_source(uuid) FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
