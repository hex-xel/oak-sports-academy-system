BEGIN;
ALTER TABLE public.trial_assessments ADD COLUMN no_show boolean NOT NULL DEFAULT false;
ALTER TABLE public.trial_assessments ADD COLUMN decision_note text;
ALTER TABLE public.trial_assessments ADD CONSTRAINT trial_no_show_note
  CHECK ((decision_note IS NULL OR length(decision_note)<=500) AND (no_show OR decision_note IS NULL));
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
CREATE FUNCTION public.oak_assessment_no_show(
  p_application uuid,p_operation uuid,p_version integer,p_actor uuid,p_note text
) RETURNS TABLE(outcome text,"newStatus" text,"newVersion" integer,"deliveryId" uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app public.registration_applications%ROWTYPE; trial public.trial_assessments%ROWTYPE;
  change record; note text := nullif(btrim(p_note),'');
BEGIN
  IF NOT public.oak_registration_is_admin() OR public.oak_current_user_id() IS DISTINCT FROM p_actor THEN
    RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::text,NULL::integer,NULL::uuid; RETURN;
  END IF;
  IF p_operation IS NULL OR p_version IS NULL OR p_version<1 THEN
    RETURN QUERY SELECT 'INVALID'::text,NULL::text,NULL::integer,NULL::uuid; RETURN;
  END IF;
  SELECT * INTO app FROM public.registration_applications WHERE id=p_application FOR UPDATE;
  IF NOT FOUND OR app.stage<>'SUBMITTED' THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text,NULL::text,NULL::integer,NULL::uuid; RETURN;
  END IF;
  SELECT * INTO trial FROM public.trial_assessments WHERE "applicationId"=p_application FOR UPDATE;
  IF trial.id IS NULL OR trial."endsAt">clock_timestamp() OR length(note)>500 THEN
    RETURN QUERY SELECT 'CONFLICT'::text,NULL::text,NULL::integer,NULL::uuid; RETURN;
  END IF;
  IF trial."completedAt" IS NOT NULL THEN
    IF NOT trial.no_show OR trial."decisionOperationId" IS DISTINCT FROM p_operation
      OR trial.decision_note IS DISTINCT FROM note OR app.status<>'REJECTED' THEN
      RETURN QUERY SELECT 'CONFLICT'::text,NULL::text,NULL::integer,NULL::uuid; RETURN;
    END IF;
  ELSIF app.status<>'FREE_TRIAL_SCHEDULED' OR app.version<>p_version THEN
    RETURN QUERY SELECT 'CONFLICT'::text,NULL::text,NULL::integer,NULL::uuid; RETURN;
  END IF;
  SELECT * INTO change FROM public.oak_assessment_decide(p_application,p_operation,p_version,'REJECT',p_actor);
  IF change.outcome='OK' THEN
    UPDATE public.trial_assessments SET no_show=true,decision_note=note WHERE id=trial.id;
  END IF;
  RETURN QUERY SELECT change.outcome,change."newStatus",change."newVersion",change."deliveryId";
END;
$fn$;
ALTER FUNCTION public.oak_assessment_no_show(uuid,uuid,integer,uuid,text) OWNER TO oak_registration_owner;
REVOKE ALL ON FUNCTION public.oak_assessment_no_show(uuid,uuid,integer,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_assessment_no_show(uuid,uuid,integer,uuid,text) TO oak_runtime;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
