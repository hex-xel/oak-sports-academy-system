BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

GRANT SELECT ON public.module_3_evaluations, public.yellow_belt_promotions TO oak_enrollment_owner;
CREATE POLICY module_3_owner_read ON public.module_3_evaluations FOR SELECT TO oak_enrollment_owner USING (true);
CREATE POLICY yellow_belt_owner_read ON public.yellow_belt_promotions FOR SELECT TO oak_enrollment_owner USING (true);

GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_3_read(p_student uuid) RETURNS jsonb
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
    'eligible', completed = 2 AND promotion.id IS NULL AND latest.result IS DISTINCT FROM 'Passed',
    'version', coalesce(latest.attempt, 0),
    'latestAttempt', CASE WHEN latest.id IS NOT NULL THEN jsonb_build_object(
      'id', latest.id, 'attempt', latest.attempt, 'result', latest.result, 'recordedAt', latest."recordedAt") END,
    'promotion', CASE WHEN promotion.id IS NOT NULL THEN jsonb_build_object(
      'id', promotion.id, 'evaluationId', promotion."evaluationId", 'fromBelt', 'White Belt',
      'toBelt', 'Yellow Belt', 'promotedAt', promotion."promotedAt") END
  );
END
$fn$;
REVOKE ALL ON FUNCTION public.oak_module_3_read(uuid) FROM PUBLIC, oak_runtime;
DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_3_read(uuid) FROM %I', platform_role);
  END LOOP;
END
$acl$;
GRANT EXECUTE ON FUNCTION public.oak_module_3_read(uuid) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
