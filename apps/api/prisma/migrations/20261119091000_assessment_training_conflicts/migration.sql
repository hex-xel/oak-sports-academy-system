BEGIN;
-- Reuse scheduling's existing serialization lock for both kinds of booking.
GRANT SELECT ON public.group_training_sessions TO oak_registration_owner;
CREATE POLICY assessment_conflict_class_read ON public.group_training_sessions
  FOR SELECT TO oak_registration_owner USING(true);
GRANT CREATE ON SCHEMA public TO oak_registration_owner;

CREATE FUNCTION public.oak_assessment_interval_conflicts(p_start timestamptz,p_end timestamptz)
RETURNS TABLE(assessment boolean,training boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF NOT public.oak_registration_is_admin() THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
  IF p_start IS NULL OR p_end IS NULL OR p_end<=p_start THEN RAISE EXCEPTION 'Invalid interval' USING ERRCODE='22023'; END IF;
  RETURN QUERY SELECT
    EXISTS(SELECT 1 FROM public.trial_slots s WHERE s.active AND s.starts_at<p_end AND p_start<s.ends_at)
      OR EXISTS(SELECT 1 FROM public.trial_assessments t JOIN public.registration_applications a ON a.id=t."applicationId"
        WHERE a.status='FREE_TRIAL_SCHEDULED' AND t."startsAt"<p_end AND p_start<t."endsAt"),
    EXISTS(SELECT 1 FROM public.group_training_sessions s WHERE s.state<>'CANCELLED' AND s."startsAt"<p_end AND p_start<s."endsAt");
END;
$fn$;

CREATE FUNCTION public.oak_guard_assessment_training_overlap()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE start_at timestamptz; end_at timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
  IF TG_TABLE_NAME='group_training_sessions' THEN
    IF NEW.state='CANCELLED' THEN RETURN NEW; END IF;
    start_at:=NEW."startsAt"; end_at:=NEW."endsAt";
    IF EXISTS(SELECT 1 FROM public.trial_slots s WHERE s.active AND s.starts_at<end_at AND start_at<s.ends_at)
      OR EXISTS(SELECT 1 FROM public.trial_assessments t JOIN public.registration_applications a ON a.id=t."applicationId"
        WHERE a.status='FREE_TRIAL_SCHEDULED' AND t."startsAt"<end_at AND start_at<t."endsAt") THEN
      RAISE EXCEPTION 'oak_assessment_training_overlap' USING ERRCODE='23P01';
    END IF;
  ELSE
    IF TG_TABLE_NAME='trial_slots' THEN
      IF NOT NEW.active THEN RETURN NEW; END IF;
      start_at:=NEW.starts_at; end_at:=NEW.ends_at;
    ELSE
      start_at:=NEW."startsAt"; end_at:=NEW."endsAt";
    END IF;
    IF EXISTS(SELECT 1 FROM public.group_training_sessions s WHERE s.state<>'CANCELLED'
      AND s."startsAt"<end_at AND start_at<s."endsAt") THEN
      RAISE EXCEPTION 'oak_assessment_training_overlap' USING ERRCODE='23P01';
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;
ALTER FUNCTION public.oak_assessment_interval_conflicts(timestamptz,timestamptz) OWNER TO oak_registration_owner;
ALTER FUNCTION public.oak_guard_assessment_training_overlap() OWNER TO oak_registration_owner;
REVOKE ALL ON FUNCTION public.oak_assessment_interval_conflicts(timestamptz,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.oak_guard_assessment_training_overlap() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_assessment_interval_conflicts(timestamptz,timestamptz) TO oak_runtime;
CREATE TRIGGER assessment_training_overlap BEFORE INSERT OR UPDATE OF "startsAt","endsAt",state ON public.group_training_sessions
  FOR EACH ROW EXECUTE FUNCTION public.oak_guard_assessment_training_overlap();
CREATE TRIGGER assessment_training_overlap BEFORE INSERT OR UPDATE OF starts_at,ends_at,active ON public.trial_slots
  FOR EACH ROW EXECUTE FUNCTION public.oak_guard_assessment_training_overlap();
CREATE TRIGGER assessment_training_overlap BEFORE INSERT OR UPDATE OF "startsAt","endsAt" ON public.trial_assessments
  FOR EACH ROW EXECUTE FUNCTION public.oak_guard_assessment_training_overlap();
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
