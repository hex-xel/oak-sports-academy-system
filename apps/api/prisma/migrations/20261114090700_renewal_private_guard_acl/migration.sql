-- T007: normalize private trigger ACLs, including the legacy enrollment guard.
-- Supabase default privileges must not leave a platform EXECUTE exception.
-- No callable business entry point or stored source/hash is changed.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
REVOKE ALL ON FUNCTION public.oak_guard_enrollment_records() FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_guard_enrollment_records() FROM %I',r);
  END IF;
 END LOOP;
END $acl$;
COMMIT;
