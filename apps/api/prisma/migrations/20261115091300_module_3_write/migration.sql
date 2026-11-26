BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
GRANT INSERT ON public.module_3_evaluations, public.yellow_belt_promotions TO oak_enrollment_owner;
CREATE POLICY module_3_owner_insert ON public.module_3_evaluations FOR INSERT TO oak_enrollment_owner WITH CHECK (true);
CREATE POLICY yellow_belt_owner_insert ON public.yellow_belt_promotions FOR INSERT TO oak_enrollment_owner WITH CHECK (true);

GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_3_write(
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
    IF latest.result = 'Passed' OR revision = 2147483647 THEN RETURN NULL; END IF;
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
REVOKE ALL ON FUNCTION public.oak_module_3_write(uuid,uuid,integer,text,uuid,boolean) FROM PUBLIC, oak_runtime;
DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_3_write(uuid,uuid,integer,text,uuid,boolean) FROM %I', platform_role);
  END LOOP;
END
$acl$;
GRANT EXECUTE ON FUNCTION public.oak_module_3_write(uuid,uuid,integer,text,uuid,boolean) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
