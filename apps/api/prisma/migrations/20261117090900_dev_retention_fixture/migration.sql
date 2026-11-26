BEGIN;

-- Only the development fixture provisioner inserts markers. Runtime never registers targets.
CREATE TABLE public.dev_retention_cases (
  id uuid PRIMARY KEY,
  application_id uuid UNIQUE,
  confirmed_by uuid,
  confirmed_at timestamptz,
  completed_at timestamptz,
  hold boolean NOT NULL DEFAULT false,
  CHECK ((confirmed_at IS NULL) = (confirmed_by IS NULL)),
  CHECK (completed_at IS NULL OR (application_id IS NULL AND confirmed_at IS NOT NULL))
);
ALTER TABLE public.dev_retention_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dev_retention_cases FORCE ROW LEVEL SECURITY;
CREATE POLICY dev_retention_case_admin ON public.dev_retention_cases
  TO oak_registration_owner USING (public.oak_registration_is_admin())
  WITH CHECK (public.oak_registration_is_admin());
GRANT SELECT, UPDATE (application_id, confirmed_by, confirmed_at, completed_at)
  ON public.dev_retention_cases TO oak_registration_owner;

-- The cleanup role can remove only children of a confirmed fixture.
DO $policy$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['registration_documents','student_profiles','consent_evidence',
      'registration_capabilities','email_verification_challenges','email_deliveries','trial_assessments']
  LOOP
    EXECUTE format('GRANT DELETE ON public.%I TO oak_registration_owner', relation);
    EXECUTE format('CREATE POLICY dev_retention_delete ON public.%I FOR DELETE TO oak_registration_owner
      USING (EXISTS (SELECT 1 FROM public.dev_retention_cases c
        WHERE c.application_id = "applicationId" AND c.confirmed_at IS NOT NULL AND NOT c.hold))', relation);
  END LOOP;
END
$policy$;

GRANT DELETE ON public.registration_applications, public.users TO oak_registration_owner;
CREATE POLICY dev_retention_application_delete ON public.registration_applications
  FOR DELETE TO oak_registration_owner USING (EXISTS (
    SELECT 1 FROM public.dev_retention_cases c WHERE c.application_id = registration_applications.id AND c.confirmed_at IS NOT NULL AND NOT c.hold
  ));
CREATE POLICY dev_retention_user_delete ON public.users FOR DELETE TO oak_registration_owner
  USING (role = 'STUDENT' AND status = 'SUSPENDED'
    AND email = 'retention-' || id::text || '@example.invalid'
    AND public.oak_registration_is_admin());

GRANT SELECT ("applicationId") ON public.enrollment_checkouts TO oak_registration_owner;
CREATE POLICY dev_retention_checkout_read ON public.enrollment_checkouts
  FOR SELECT TO oak_registration_owner USING (public.oak_registration_is_admin() AND EXISTS (
    SELECT 1 FROM public.dev_retention_cases c WHERE c.application_id = "applicationId"
  ));

GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;
CREATE FUNCTION public.oak_dev_retention_claim(p_case uuid)
RETURNS TABLE (accepted boolean, files jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  c public.dev_retention_cases%ROWTYPE;
  a public.registration_applications%ROWTYPE;
BEGIN
  IF NOT public.oak_registration_is_admin() THEN
    RAISE EXCEPTION 'Administrator session required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO c FROM public.dev_retention_cases WHERE id = p_case FOR UPDATE;
  IF NOT FOUND OR c.hold THEN RETURN QUERY SELECT false, '[]'::jsonb; RETURN; END IF;
  IF c.completed_at IS NOT NULL THEN RETURN QUERY SELECT true, '[]'::jsonb; RETURN; END IF;

  SELECT * INTO a FROM public.registration_applications WHERE id = c.application_id FOR UPDATE;
  IF NOT FOUND OR a.stage <> 'SUBMITTED' OR a.status <> 'APPROVED'
    OR a."approvedAt" IS NULL OR a."approvedAt" + interval '37 days' > statement_timestamp()
    OR EXISTS (SELECT 1 FROM public.enrollment_checkouts e WHERE e."applicationId" = a.id)
  THEN RETURN QUERY SELECT false, '[]'::jsonb; RETURN; END IF;

  IF c.confirmed_at IS NULL THEN
    UPDATE public.users u SET status = 'SUSPENDED'
    WHERE u.id = a."userId" AND u.role = 'STUDENT' AND u.status = 'ACTIVE'
      AND u.email = 'retention-' || u.id::text || '@example.invalid';
    IF NOT FOUND THEN RETURN QUERY SELECT false, '[]'::jsonb; RETURN; END IF;
    UPDATE public.dev_retention_cases SET confirmed_at = clock_timestamp(),
      confirmed_by = public.oak_current_user_id() WHERE id = p_case;
  END IF;
  RETURN QUERY SELECT true, coalesce((
    SELECT jsonb_agg(d."objectKey" ORDER BY d.id)
    FROM public.registration_documents d WHERE d."applicationId" = a.id
  ), '[]'::jsonb);
END;
$fn$;

CREATE FUNCTION public.oak_dev_retention_finish(p_case uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  c public.dev_retention_cases%ROWTYPE;
  account_id uuid;
BEGIN
  IF NOT public.oak_registration_is_admin() THEN
    RAISE EXCEPTION 'Administrator session required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO c FROM public.dev_retention_cases WHERE id = p_case FOR UPDATE;
  IF NOT FOUND OR c.hold OR c.confirmed_at IS NULL THEN RETURN 'blocked'; END IF;
  IF c.completed_at IS NOT NULL THEN RETURN 'already'; END IF;
  SELECT "userId" INTO account_id FROM public.registration_applications
    WHERE id = c.application_id AND stage = 'SUBMITTED' AND status = 'APPROVED' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'blocked'; END IF;

  DELETE FROM public.registration_documents WHERE "applicationId" = c.application_id;
  DELETE FROM public.student_profiles WHERE "applicationId" = c.application_id;
  DELETE FROM public.consent_evidence WHERE "applicationId" = c.application_id;
  DELETE FROM public.registration_capabilities WHERE "applicationId" = c.application_id;
  DELETE FROM public.email_verification_challenges WHERE "applicationId" = c.application_id;
  DELETE FROM public.email_deliveries WHERE "applicationId" = c.application_id;
  DELETE FROM public.trial_assessments WHERE "applicationId" = c.application_id;
  DELETE FROM public.registration_applications WHERE id = c.application_id;
  DELETE FROM public.users WHERE id = account_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Fixture cleanup incomplete'; END IF;
  UPDATE public.dev_retention_cases SET application_id = NULL, completed_at = clock_timestamp() WHERE id = p_case;
  RETURN 'complete';
END;
$fn$;
CREATE FUNCTION public.oak_list_dev_retention_cases()
RETURNS TABLE (id uuid, "confirmedAt" timestamptz, "completedAt" timestamptz, "onHold" boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT c.id, c.confirmed_at, c.completed_at, c.hold FROM public.dev_retention_cases c
  WHERE public.oak_registration_is_admin()
  ORDER BY c.completed_at DESC NULLS FIRST, c.id LIMIT 50
$fn$;

RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
-- The API checks the development flag before exposing these capabilities.
REVOKE ALL ON FUNCTION public.oak_dev_retention_claim(uuid), public.oak_dev_retention_finish(uuid), public.oak_list_dev_retention_cases() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_dev_retention_claim(uuid), public.oak_dev_retention_finish(uuid),
  public.oak_list_dev_retention_cases() TO oak_runtime;
DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_dev_retention_claim(uuid), public.oak_dev_retention_finish(uuid), public.oak_list_dev_retention_cases() FROM %I', platform_role);
  END LOOP;
END
$acl$;
COMMIT;
