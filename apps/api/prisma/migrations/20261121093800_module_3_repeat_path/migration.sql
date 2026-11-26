BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_3_repeat_source(p_student uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); result uuid;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL
  AND (role='ADMIN' OR (role='STUDENT' AND id=p_student))) THEN RAISE EXCEPTION 'Authorized session required' USING ERRCODE='42501'; END IF;
 SELECT a.id INTO result FROM public.module_checklist_attempts a
 JOIN public.module_checklist_appointments bound ON bound."attemptId"=a.id AND bound."studentId"=p_student
 JOIN public.module_3_evaluations v ON v.id=bound."evaluationId" AND v."userId"=p_student
 JOIN LATERAL(SELECT c.choice FROM public.module_checklist_choices c WHERE c."attemptId"=a.id AND c."studentId"=p_student ORDER BY c.version DESC LIMIT 1) selected ON selected.choice='repeat'
 WHERE a.module=3 AND a."studentId"=p_student
  AND NOT EXISTS(SELECT 1 FROM public.module_checklist_attempts newer WHERE newer."studentId"=p_student AND (newer."recordedAt",newer.id)>(a."recordedAt",a.id))
  AND NOT EXISTS(SELECT 1 FROM public.module_3_evaluations newer WHERE newer."userId"=p_student AND newer.attempt>v.attempt)
  AND NOT EXISTS(SELECT 1 FROM public.yellow_belt_promotions WHERE "userId"=p_student)
  AND EXISTS(SELECT 1 FROM public.oak_schedule_paid_source(p_student) paid WHERE paid."studentType"='NEW_WHITE_BELT');
 RETURN result;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_3_repeat_source(uuid) FROM PUBLIC,oak_runtime;

CREATE OR REPLACE FUNCTION public.oak_module_3_read(p_student uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  actor uuid := public.oak_current_user_id();
  target uuid := coalesce(p_student, actor);
  source uuid;
  completed integer;
  latest public.module_3_evaluations;
  promotion public.yellow_belt_promotions;
BEGIN
  IF actor IS NULL OR NOT EXISTS (
    SELECT FROM public.users WHERE id = actor
      AND (role = 'ADMIN' OR (role = 'STUDENT' AND target = actor))
  ) THEN
    RAISE EXCEPTION 'Authorized session required' USING ERRCODE = '42501';
  END IF;

  SELECT e.id INTO source
  FROM public.student_enrollments e
  WHERE e."userId" = target;

  SELECT count(*) INTO completed FROM public.module_progress
  WHERE "enrollmentId" = source AND "userId" = target AND module IN (1, 2) AND state = 'COMPLETED';

  SELECT * INTO latest FROM public.module_3_evaluations
  WHERE "enrollmentId" = source AND "userId" = target ORDER BY attempt DESC LIMIT 1;

  SELECT * INTO promotion FROM public.yellow_belt_promotions
  WHERE "enrollmentId" = source AND "userId" = target;

  RETURN jsonb_build_object(
    'studentId', target,
    'eligible', completed = 2 AND promotion.id IS NULL AND (CASE WHEN EXISTS(SELECT 1 FROM public.module_checklist_appointments WHERE "evaluationId"=latest.id) THEN public.oak_module_3_repeat_source(target) IS NOT NULL ELSE latest.result IS DISTINCT FROM 'Passed' END),
    'version', coalesce(latest.attempt, 0),
    'latestAttempt', CASE WHEN latest.id IS NOT NULL THEN jsonb_build_object(
      'id', latest.id, 'attempt', latest.attempt, 'result', latest.result, 'recordedAt', latest."recordedAt") END,
    'promotion', CASE WHEN promotion.id IS NOT NULL THEN jsonb_build_object(
      'id', promotion.id, 'evaluationId', promotion."evaluationId", 'fromBelt', 'White Belt',
      'toBelt', 'Yellow Belt', 'promotedAt', promotion."promotedAt") END
  );
END
$fn$;
CREATE OR REPLACE FUNCTION public.oak_module_3_write(
  p_student uuid, p_operation uuid, p_version integer, p_result text,
  p_evaluation uuid, p_confirmed boolean
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  actor uuid := public.oak_current_user_id();
  source uuid;
  latest public.module_3_evaluations;
  evaluation public.module_3_evaluations;
  promotion public.yellow_belt_promotions;
  saved_id uuid := gen_random_uuid();
  revision integer;
  action text;
  head text;
  payload text;
  digest text;
  saved timestamptz(3);
BEGIN
  IF NOT EXISTS (SELECT FROM public.users WHERE id = actor AND role = 'ADMIN') THEN
    RAISE EXCEPTION 'Admin session required' USING ERRCODE = '42501';
  END IF;
  IF p_student IS NULL OR p_operation IS NULL OR p_version IS NULL OR p_version < 0
    OR p_confirmed IS DISTINCT FROM true
    OR (p_evaluation IS NULL AND (p_result IS NULL OR p_result NOT IN ('Passed','Failed')))
    OR (p_evaluation IS NOT NULL AND p_result IS NOT NULL) THEN
    RETURN NULL;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:' || p_student::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('module-3-operation:' || p_operation::text, 0));
  IF public.oak_current_user_id() IS DISTINCT FROM actor THEN
    RAISE EXCEPTION 'Session required' USING ERRCODE = '28000';
  END IF;

  SELECT * INTO evaluation FROM public.module_3_evaluations WHERE "operationId" = p_operation;
  IF FOUND THEN
    IF evaluation."userId" = p_student AND evaluation."actorId" = actor
      AND evaluation.attempt - 1 = p_version AND evaluation.result = p_result AND p_evaluation IS NULL THEN
      RETURN evaluation.id;
    END IF;
    RETURN NULL;
  END IF;
  SELECT * INTO promotion FROM public.yellow_belt_promotions WHERE "operationId" = p_operation;
  IF FOUND THEN
    IF promotion."userId" = p_student AND promotion."actorId" = actor AND promotion."evaluationId" = p_evaluation
      AND EXISTS (SELECT FROM public.module_3_evaluations WHERE id = p_evaluation AND attempt = p_version) THEN
      RETURN promotion.id;
    END IF;
    RETURN NULL;
  END IF;

  SELECT e.id INTO source FROM public.student_enrollments e
  JOIN public.registration_applications a ON a.id = e."applicationId" AND a."userId" = e."userId"
  JOIN public.users u ON u.id = e."userId"
  WHERE e."userId" = p_student AND a."studentType" = 'NEW_WHITE_BELT'
    AND u.role = 'STUDENT' AND u.status = 'ACTIVE' AND u."emailVerifiedAt" IS NOT NULL;
  IF source IS NULL OR (SELECT count(*) FROM public.module_progress
    WHERE "enrollmentId" = source AND "userId" = p_student AND module IN (1,2) AND state = 'COMPLETED') <> 2
    OR EXISTS (SELECT FROM public.yellow_belt_promotions WHERE "userId" = p_student) THEN
    RETURN NULL;
  END IF;

  SELECT * INTO latest FROM public.module_3_evaluations
  WHERE "enrollmentId" = source ORDER BY attempt DESC LIMIT 1;
  revision := coalesce(latest.attempt, 0);
  IF revision <> p_version THEN RETURN NULL; END IF;

  IF p_evaluation IS NULL THEN
    IF revision=2147483647 OR (latest.result='Passed' OR EXISTS(SELECT 1 FROM public.module_checklist_appointments WHERE "evaluationId"=latest.id)) AND public.oak_module_3_repeat_source(p_student) IS NULL THEN RETURN NULL; END IF;
    INSERT INTO public.module_3_evaluations(id,"enrollmentId","userId","actorId","operationId",attempt,result)
    VALUES(saved_id,source,p_student,actor,p_operation,revision+1,p_result);
    action := 'MODULE_3_EVALUATED';
  ELSE
    IF latest.id IS DISTINCT FROM p_evaluation OR latest.result IS DISTINCT FROM 'Passed' THEN RETURN NULL; END IF;
    INSERT INTO public.yellow_belt_promotions(id,"enrollmentId","userId","actorId","operationId","evaluationId")
    VALUES(saved_id,source,p_student,actor,p_operation,p_evaluation);
    action := 'YELLOW_BELT_PROMOTED';
  END IF;
  payload := encode(sha256(convert_to(jsonb_build_object('recordId',saved_id)::text,'UTF8')),'hex');
  head := public.oak_audit_head();
  saved := clock_timestamp();
  digest := encode(sha256(convert_to(head || to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    || actor::text || action || 'ModuleProgress' || p_student::text || payload,'UTF8')),'hex');
  INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
  VALUES(gen_random_uuid(),saved,actor,action,'ModuleProgress',p_student::text,payload,head,digest);
  RETURN saved_id;
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.oak_module_3_write(uuid,uuid,integer,text,uuid,boolean) FROM oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
