-- Deferred triggers execute at transaction commit after the RPC definer returns.
-- Keep private snapshot reads with the narrow enrollment owner, not runtime.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
ALTER FUNCTION public.oak_check_module_regular_quote() OWNER TO oak_enrollment_owner;
ALTER FUNCTION public.oak_check_module_regular_quote() SECURITY DEFINER;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
