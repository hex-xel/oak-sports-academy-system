BEGIN;
GRANT CREATE ON SCHEMA public TO oak_registration_owner;

-- The caller invokes this inside the same transaction as oak_registration_submit.
CREATE FUNCTION public.oak_registration_reserve_trial(p_slot uuid, p_version integer)
RETURNS TABLE(outcome text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app uuid := public.oak_current_registration_id(true);
  application public.registration_applications%ROWTYPE;
  slot public.trial_slots%ROWTYPE; choice public.registration_trial_choices%ROWTYPE; booked integer;
BEGIN
  IF app IS NULL THEN RAISE EXCEPTION 'Registration authorization required' USING ERRCODE='28000'; END IF;
  SELECT * INTO application FROM public.registration_applications WHERE id=app FOR UPDATE;
  IF application.stage<>'SUBMITTED' OR application.status NOT IN ('NEW','FREE_TRIAL_SCHEDULED') THEN
    RETURN QUERY SELECT 'CONFLICT'::text; RETURN;
  END IF;
  SELECT * INTO choice FROM public.registration_trial_choices WHERE application_id=app;
  IF FOUND THEN
    RETURN QUERY SELECT CASE WHEN choice.slot_id=p_slot AND choice.selected_version=p_version
      THEN 'OK' ELSE 'CONFLICT' END::text; RETURN;
  END IF;
  SELECT * INTO slot FROM public.trial_slots WHERE id=p_slot FOR UPDATE;
  IF NOT FOUND OR NOT slot.active OR slot.starts_at<=clock_timestamp() OR slot.version IS DISTINCT FROM p_version THEN
    RETURN QUERY SELECT 'UNAVAILABLE'::text; RETURN;
  END IF;
  SELECT count(*) INTO booked FROM public.registration_trial_choices c
    JOIN public.registration_applications a ON a.id=c.application_id
    WHERE c.slot_id=p_slot AND a.status<>'REJECTED';
  IF booked>=slot.capacity THEN RETURN QUERY SELECT 'UNAVAILABLE'::text; RETURN; END IF;
  INSERT INTO public.registration_trial_choices(application_id,slot_id,selected_version,selected_start,selected_end)
    VALUES(app,p_slot,slot.version,slot.starts_at,slot.ends_at);
  RETURN QUERY SELECT 'OK'::text;
END;
$fn$;
ALTER FUNCTION public.oak_registration_reserve_trial(uuid,integer) OWNER TO oak_registration_owner;
REVOKE ALL ON FUNCTION public.oak_registration_reserve_trial(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_registration_reserve_trial(uuid,integer) TO oak_runtime;

-- Aggregate availability through the owner while exposing no applicant identities.
CREATE FUNCTION public.oak_trial_slots_list()
RETURNS TABLE(id uuid, starts_at timestamptz, ends_at timestamptz, capacity integer,
  active boolean, version integer, remaining integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT s.id,s.starts_at,s.ends_at,s.capacity,s.active,s.version,
    greatest(0,s.capacity-count(c.application_id) FILTER (WHERE a.status<>'REJECTED')::integer)
  FROM public.trial_slots s
  LEFT JOIN public.registration_trial_choices c ON c.slot_id=s.id
  LEFT JOIN public.registration_applications a ON a.id=c.application_id
  WHERE s.starts_at>statement_timestamp() AND
    (public.oak_registration_is_admin() OR (public.oak_current_registration_id(true) IS NOT NULL AND s.active))
  GROUP BY s.id ORDER BY s.starts_at,s.id LIMIT 200;
$fn$;
ALTER FUNCTION public.oak_trial_slots_list() OWNER TO oak_registration_owner;
REVOKE ALL ON FUNCTION public.oak_trial_slots_list() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_trial_slots_list() TO oak_runtime;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
