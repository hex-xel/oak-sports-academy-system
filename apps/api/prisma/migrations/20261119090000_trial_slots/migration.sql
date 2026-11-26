BEGIN;

CREATE TABLE public.trial_slots (
  id uuid PRIMARY KEY,
  starts_at timestamptz(3) NOT NULL,
  ends_at timestamptz(3) NOT NULL,
  capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 10),
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX trial_slots_starts_at_id_idx ON public.trial_slots (starts_at, id);

CREATE TABLE public.trial_slot_operations (
  operation_id uuid PRIMARY KEY,
  slot_id uuid NOT NULL REFERENCES public.trial_slots(id) ON DELETE RESTRICT,
  actor_id uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  payload jsonb NOT NULL,
  result_version integer NOT NULL
);

CREATE TABLE public.registration_trial_choices (
  application_id uuid PRIMARY KEY REFERENCES public.registration_applications(id) ON DELETE RESTRICT,
  slot_id uuid NOT NULL REFERENCES public.trial_slots(id) ON DELETE RESTRICT,
  selected_version integer NOT NULL CHECK (selected_version > 0),
  selected_start timestamptz(3) NOT NULL,
  selected_end timestamptz(3) NOT NULL,
  selected_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CHECK (selected_end > selected_start)
);
CREATE INDEX registration_trial_choices_slot ON public.registration_trial_choices(slot_id);

ALTER TABLE public.trial_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_slots FORCE ROW LEVEL SECURITY;
ALTER TABLE public.trial_slot_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_slot_operations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.registration_trial_choices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.registration_trial_choices FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.trial_slots, public.trial_slot_operations, public.registration_trial_choices FROM PUBLIC, oak_runtime;
GRANT SELECT ON public.trial_slots, public.registration_trial_choices TO oak_runtime;
GRANT SELECT, INSERT, UPDATE ON public.trial_slots TO oak_registration_owner;
GRANT SELECT, INSERT ON public.trial_slot_operations, public.registration_trial_choices TO oak_registration_owner;

CREATE POLICY trial_slot_read ON public.trial_slots FOR SELECT TO oak_runtime
  USING (public.oak_registration_is_admin() OR
    (public.oak_current_registration_id(true) IS NOT NULL AND active AND starts_at > clock_timestamp()));
CREATE POLICY trial_slot_owner ON public.trial_slots TO oak_registration_owner USING (true) WITH CHECK (true);
CREATE POLICY trial_slot_operation_owner ON public.trial_slot_operations TO oak_registration_owner USING (true) WITH CHECK (true);
CREATE POLICY trial_choice_read ON public.registration_trial_choices FOR SELECT TO oak_runtime
  USING (public.oak_registration_is_admin() OR application_id = public.oak_current_registration_id(true));
CREATE POLICY trial_choice_owner ON public.registration_trial_choices TO oak_registration_owner USING (true) WITH CHECK (true);

GRANT CREATE ON SCHEMA public TO oak_registration_owner;
CREATE FUNCTION public.oak_trial_slot_save(
  p_id uuid, p_operation uuid, p_version integer,
  p_start timestamptz, p_end timestamptz, p_capacity integer, p_active boolean
) RETURNS TABLE(outcome text, new_version integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE current_slot public.trial_slots%ROWTYPE; op public.trial_slot_operations%ROWTYPE;
  actor uuid := public.oak_current_user_id(); payload jsonb;
BEGIN
  IF NOT public.oak_registration_is_admin() THEN
    RETURN QUERY SELECT 'FORBIDDEN'::text, NULL::integer; RETURN;
  END IF;
  IF p_id IS NULL OR p_operation IS NULL OR p_version IS NULL OR p_version < 0
    OR p_start IS NULL OR p_end IS NULL OR p_end <= p_start
    OR p_capacity IS NULL OR p_capacity NOT BETWEEN 1 AND 10 OR p_active IS NULL THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::integer; RETURN;
  END IF;
  -- One operation receipt serializes retries even if they target different slots.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_operation::text, 1911));
  payload := jsonb_build_object('id',p_id,'version',p_version,'start',p_start,'end',p_end,'capacity',p_capacity,'active',p_active);
  SELECT * INTO op FROM public.trial_slot_operations WHERE operation_id=p_operation;
  IF FOUND THEN
    IF op.actor_id=actor AND op.payload=payload THEN
      RETURN QUERY SELECT 'REPLAY'::text,op.result_version;
    ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::integer; END IF;
    RETURN;
  END IF;
  IF p_start <= clock_timestamp() THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::integer; RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_id::text, 1912));
  SELECT * INTO current_slot FROM public.trial_slots WHERE id=p_id FOR UPDATE;
  IF FOUND THEN
    IF current_slot.version<>p_version OR EXISTS(
      SELECT 1 FROM public.registration_trial_choices WHERE slot_id=p_id
    ) THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::integer; RETURN; END IF;
    UPDATE public.trial_slots SET starts_at=p_start,ends_at=p_end,capacity=p_capacity,
      active=p_active,version=version+1 WHERE id=p_id RETURNING * INTO current_slot;
  ELSE
    IF p_version<>0 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::integer; RETURN; END IF;
    INSERT INTO public.trial_slots(id,starts_at,ends_at,capacity,active)
      VALUES(p_id,p_start,p_end,p_capacity,p_active) RETURNING * INTO current_slot;
  END IF;
  INSERT INTO public.trial_slot_operations(operation_id,slot_id,actor_id,payload,result_version)
    VALUES(p_operation,p_id,actor,payload,current_slot.version);
  RETURN QUERY SELECT 'OK'::text,current_slot.version;
END;
$fn$;
ALTER FUNCTION public.oak_trial_slot_save(uuid,uuid,integer,timestamptz,timestamptz,integer,boolean) OWNER TO oak_registration_owner;
REVOKE ALL ON FUNCTION public.oak_trial_slot_save(uuid,uuid,integer,timestamptz,timestamptz,integer,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_trial_slot_save(uuid,uuid,integer,timestamptz,timestamptz,integer,boolean) TO oak_runtime;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
