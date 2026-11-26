BEGIN;
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;

CREATE FUNCTION public.oak_lock_live_registration_draft()
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  draft_id uuid := public.oak_current_registration_id(false);
  draft public.registration_applications%ROWTYPE;
BEGIN
  IF draft_id IS NULL THEN RETURN false; END IF;
  SELECT * INTO draft FROM public.registration_applications WHERE id = draft_id FOR UPDATE;
  RETURN FOUND AND public.oak_current_registration_id(false) IS NOT DISTINCT FROM draft_id
    AND (draft.stage = 'SUBMITTED' OR draft."draftActiveUntil" IS NULL
      OR draft."draftActiveUntil" > clock_timestamp());
END;
$fn$;

CREATE FUNCTION public.oak_sweep_registration_drafts(p_replacement_hash text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  expired_email text;
  retired integer := 0;
BEGIN
  FOR expired_email IN
    SELECT u.email FROM public.registration_applications a
    JOIN public.users u ON u.id = a."userId"
    WHERE a.stage = 'DRAFT' AND a.status = 'NEW' AND u.role = 'STUDENT'
      AND u.status = 'PENDING_APPROVAL' AND a."draftActiveUntil" <= statement_timestamp()
    ORDER BY u.email LIMIT 20
  LOOP
    IF public.oak_retire_registration_draft(expired_email, p_replacement_hash) THEN
      retired := retired + 1;
    END IF;
  END LOOP;
  RETURN retired;
END;
$fn$;

REVOKE ALL ON FUNCTION public.oak_lock_live_registration_draft(),
  public.oak_sweep_registration_drafts(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_lock_live_registration_draft(),
  public.oak_sweep_registration_drafts(text) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;

DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_lock_live_registration_draft(), public.oak_sweep_registration_drafts(text) FROM %I', platform_role);
  END LOOP;
END
$acl$;
COMMIT;
