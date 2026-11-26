BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.registration_applications
  ADD COLUMN "draftActiveUntil" timestamptz(3);

GRANT SELECT ("draftActiveUntil"), UPDATE ("draftActiveUntil")
  ON public.registration_applications TO oak_registration_owner;
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;

CREATE FUNCTION public.oak_touch_registration_draft()
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  draft_id uuid := public.oak_current_registration_id(false);
BEGIN
  IF draft_id IS NULL THEN
    RAISE EXCEPTION 'Registration authorization required' USING ERRCODE = '28000';
  END IF;

  UPDATE public.registration_applications a
  SET "draftActiveUntil" = greatest(a."draftActiveUntil", clock_timestamp() + interval '10 minutes')
  WHERE a.id = draft_id AND a.stage = 'DRAFT' AND a.status = 'NEW';
  RETURN FOUND;
END;
$fn$;

REVOKE ALL ON FUNCTION public.oak_touch_registration_draft() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_touch_registration_draft() TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;

DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_touch_registration_draft() FROM %I', platform_role);
  END LOOP;
END
$acl$;
COMMIT;
