BEGIN;
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;
CREATE OR REPLACE FUNCTION public.oak_guard_trial_slot_overlap()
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
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
