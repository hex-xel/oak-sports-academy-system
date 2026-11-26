BEGIN;
SET LOCAL lock_timeout = '5s';

GRANT UPDATE (email, "passwordHash") ON public.users TO oak_registration_owner;
CREATE POLICY registration_retire_draft_student ON public.users FOR UPDATE TO oak_registration_owner
  USING (role = 'STUDENT' AND status = 'PENDING_APPROVAL')
  WITH CHECK (role = 'STUDENT' AND status = 'SUSPENDED'
    AND email = 'expired-draft-' || id::text || '@example.invalid' AND "emailVerifiedAt" IS NULL);

GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;

CREATE FUNCTION public.oak_retire_registration_draft(p_email text, p_replacement_hash text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  draft public.registration_applications%ROWTYPE;
  retired_at timestamptz;
BEGIN
  IF p_replacement_hash IS NULL OR p_replacement_hash !~ '^\$argon2id\$'
    OR length(p_replacement_hash) > 255 THEN
    RAISE EXCEPTION 'Invalid draft retirement input' USING ERRCODE = '22023';
  END IF;

  -- Registration start also takes this lock before locking the application.
  PERFORM pg_advisory_xact_lock(hashtextextended('registration-email/' || p_email, 0));
  SELECT a.* INTO draft
  FROM public.registration_applications a JOIN public.users u ON u.id = a."userId"
  WHERE u.email = p_email AND u.role = 'STUDENT' AND u.status = 'PENDING_APPROVAL'
    AND a.stage = 'DRAFT' AND a.status = 'NEW'
    AND a."draftActiveUntil" <= statement_timestamp()
  FOR UPDATE OF a;
  IF NOT FOUND THEN RETURN false; END IF;

  retired_at := clock_timestamp();
  UPDATE public.users u
  SET email = 'expired-draft-' || u.id::text || '@example.invalid',
    "passwordHash" = p_replacement_hash, status = 'SUSPENDED',
    "emailVerifiedAt" = NULL, "updatedAt" = retired_at AT TIME ZONE 'UTC'
  WHERE u.id = draft."userId" AND u.email = p_email
    AND u.role = 'STUDENT' AND u.status = 'PENDING_APPROVAL';
  IF NOT FOUND THEN RETURN false; END IF;

  UPDATE public.registration_capabilities
  SET "revokedAt" = retired_at
  WHERE "applicationId" = draft.id AND "revokedAt" IS NULL;
  RETURN true;
END;
$fn$;

REVOKE ALL ON FUNCTION public.oak_retire_registration_draft(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_retire_registration_draft(text,text) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;

DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_retire_registration_draft(text,text) FROM %I', platform_role);
  END LOOP;
END
$acl$;
COMMIT;
