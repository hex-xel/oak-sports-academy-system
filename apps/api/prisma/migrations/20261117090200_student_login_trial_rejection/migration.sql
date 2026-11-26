BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;

-- The API calls this only for a Student whose password matched.
CREATE FUNCTION public.oak_login_trial_rejected(p_student uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public.registration_applications a
    JOIN public.users u ON u.id = a."userId"
    WHERE a."userId" = p_student AND a.stage = 'SUBMITTED'
      AND a.status = 'REJECTED' AND a."rejectedAt" IS NOT NULL
      AND u.role = 'STUDENT' AND u.status = 'PENDING_APPROVAL'
  )
$fn$;

REVOKE ALL ON FUNCTION public.oak_login_trial_rejected(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_login_trial_rejected(uuid) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_login_trial_rejected(uuid) FROM %I', platform_role);
  END LOOP;
END
$acl$;
COMMIT;
