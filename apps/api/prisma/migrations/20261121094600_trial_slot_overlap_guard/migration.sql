BEGIN;
SET LOCAL lock_timeout='5s';
CREATE FUNCTION public.oak_guard_trial_slot_overlap()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
  IF NEW.active AND EXISTS(SELECT 1 FROM public.trial_slots s
    WHERE s.id<>NEW.id AND s.active AND s.starts_at<NEW.ends_at AND NEW.starts_at<s.ends_at) THEN
    RAISE EXCEPTION 'oak_trial_slot_overlap' USING ERRCODE='23P01';
  END IF;
  RETURN NEW;
END;
$fn$;
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
ALTER FUNCTION public.oak_guard_trial_slot_overlap() OWNER TO oak_registration_owner;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
CREATE TRIGGER trial_slot_overlap BEFORE INSERT OR UPDATE OF starts_at,ends_at,active ON public.trial_slots
  FOR EACH ROW EXECUTE FUNCTION public.oak_guard_trial_slot_overlap();
REVOKE ALL ON FUNCTION public.oak_guard_trial_slot_overlap() FROM PUBLIC,oak_runtime;
DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_guard_trial_slot_overlap() FROM %I',platform_role);
  END LOOP;
END;
$acl$;
COMMIT;
