BEGIN;

CREATE TABLE public.free_trial_assessment_results (
  application_id uuid PRIMARY KEY REFERENCES public.trial_assessments("applicationId") ON DELETE CASCADE,
  operation_id uuid NOT NULL UNIQUE,
  result jsonb NOT NULL
);
ALTER TABLE public.free_trial_assessment_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.free_trial_assessment_results FORCE ROW LEVEL SECURITY;
GRANT SELECT ON public.free_trial_assessment_results TO oak_runtime, oak_registration_owner;
GRANT INSERT ON public.free_trial_assessment_results TO oak_registration_owner;
CREATE POLICY free_trial_result_admin_read ON public.free_trial_assessment_results
  FOR SELECT TO oak_runtime, oak_registration_owner USING (public.oak_registration_is_admin());
CREATE POLICY free_trial_result_admin_insert ON public.free_trial_assessment_results
  FOR INSERT TO oak_registration_owner WITH CHECK (public.oak_registration_is_admin());

GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;
CREATE FUNCTION public.oak_assessment_decide_with_result(
  p_application uuid, p_operation uuid, p_version integer, p_decision text, p_actor uuid, p_result jsonb
)
RETURNS TABLE (outcome text, "newStatus" text, "newVersion" integer, "deliveryId" uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  app public.registration_applications%ROWTYPE;
  trial public.trial_assessments%ROWTYPE;
  saved public.free_trial_assessment_results%ROWTYPE;
  change record;
  skill text;
BEGIN
  IF NOT public.oak_registration_is_admin() OR public.oak_current_user_id() IS DISTINCT FROM p_actor THEN
    RETURN QUERY SELECT 'FORBIDDEN'::text, NULL::text, NULL::integer, NULL::uuid; RETURN;
  END IF;
  IF jsonb_typeof(p_result) IS DISTINCT FROM 'object' THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::text, NULL::integer, NULL::uuid; RETURN;
  END IF;
  FOREACH skill IN ARRAY ARRAY['basicTechniques','balanceAndCoordination','flexibility','focusAndDiscipline','physicalEndurance']
  LOOP
    IF jsonb_typeof(p_result->skill) IS DISTINCT FROM 'number'
      OR coalesce(p_result->>skill, '') !~ '^[1-5]$' THEN
      RETURN QUERY SELECT 'INVALID'::text, NULL::text, NULL::integer, NULL::uuid; RETURN;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM jsonb_object_keys(p_result)) <> 7
    OR jsonb_typeof(p_result->'needsImprovement') IS DISTINCT FROM 'string'
    OR length(btrim(p_result->>'needsImprovement')) NOT BETWEEN 1 AND 1500 THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::text, NULL::integer, NULL::uuid; RETURN;
  END IF;
  SELECT * INTO app FROM public.registration_applications WHERE id = p_application FOR UPDATE;
  IF NOT FOUND OR app.stage <> 'SUBMITTED' THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::text, NULL::integer, NULL::uuid; RETURN;
  END IF;
  IF NOT coalesce(
    (app."studentType" = 'NEW_WHITE_BELT' AND p_result->>'recommendedTraining' = 'MODULE_1_TO_3') OR
    (app."studentType" = 'EXPERIENCED' AND p_result->>'recommendedTraining' IN ('REGULAR_TRAINING','ELITE_TRAINING')), false
  ) THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::text, NULL::integer, NULL::uuid; RETURN;
  END IF;
  SELECT * INTO trial FROM public.trial_assessments WHERE "applicationId" = p_application;
  SELECT * INTO saved FROM public.free_trial_assessment_results WHERE application_id = p_application;
  IF trial.id IS NULL OR trial."startsAt" > clock_timestamp() OR
    (trial."completedAt" IS NOT NULL AND (
      trial."decisionOperationId" IS DISTINCT FROM p_operation OR saved.result IS DISTINCT FROM p_result
      OR NOT coalesce((p_decision = 'APPROVE' AND app.status IN ('APPROVED','ENROLLED'))
        OR (p_decision = 'REJECT' AND app.status = 'REJECTED'), false)
    )) OR
    (trial."completedAt" IS NULL AND EXISTS (
      SELECT 1 FROM public.email_deliveries d WHERE d."operationId" = p_operation
    ))
  THEN
    RETURN QUERY SELECT 'CONFLICT'::text, NULL::text, NULL::integer, NULL::uuid; RETURN;
  END IF;

  SELECT * INTO change FROM public.oak_assessment_decide(p_application, p_operation, p_version, p_decision, p_actor);
  IF change.outcome = 'OK' AND saved.application_id IS NULL THEN
    INSERT INTO public.free_trial_assessment_results (application_id, operation_id, result)
      VALUES (p_application, p_operation, p_result);
  END IF;
  RETURN QUERY SELECT change.outcome, change."newStatus", change."newVersion", change."deliveryId";
END;
$fn$;
REVOKE ALL ON FUNCTION public.oak_assessment_decide_with_result(uuid,uuid,integer,text,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_assessment_decide_with_result(uuid,uuid,integer,text,uuid,jsonb) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;

DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON public.free_trial_assessment_results FROM %I', platform_role);
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_assessment_decide_with_result(uuid,uuid,integer,text,uuid,jsonb) FROM %I', platform_role);
  END LOOP;
END
$acl$;
COMMIT;
