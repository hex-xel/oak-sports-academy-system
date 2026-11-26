BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.belt_evaluation_applications
  ADD COLUMN reviewed_by uuid REFERENCES public.users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT belt_evaluation_review_pair CHECK ((reviewed_at IS NULL) = (reviewed_by IS NULL));
GRANT UPDATE (reviewed_at, reviewed_by) ON public.belt_evaluation_applications TO oak_enrollment_owner;
CREATE POLICY belt_evaluation_owner_review ON public.belt_evaluation_applications
  FOR UPDATE TO oak_enrollment_owner USING (reviewed_at IS NULL)
  WITH CHECK (reviewed_at IS NOT NULL AND reviewed_by = public.oak_current_user_id());

GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_review_belt_evaluation_application(p_application uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE actor uuid := public.oak_current_user_id();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = actor AND role = 'ADMIN') THEN
    RAISE EXCEPTION 'Administrator session required' USING ERRCODE = '42501';
  END IF;

  UPDATE public.belt_evaluation_applications
  SET reviewed_at = clock_timestamp(), reviewed_by = actor
  WHERE id = p_application AND reviewed_at IS NULL;

  IF FOUND THEN RETURN true; END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.belt_evaluation_applications
    WHERE id = p_application AND reviewed_at IS NOT NULL
  );
END
$fn$;
REVOKE ALL ON FUNCTION public.oak_review_belt_evaluation_application(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_review_belt_evaluation_application(uuid) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;

DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_review_belt_evaluation_application(uuid) FROM %I', platform_role);
  END LOOP;
END
$acl$;
COMMIT;
