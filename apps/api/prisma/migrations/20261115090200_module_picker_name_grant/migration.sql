-- T011 forward correction: the private picker reads the account display-name fallback.
-- The original local migration is already applied; preserve its checksum.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
GRANT SELECT("displayName") ON public.users TO oak_enrollment_owner;
COMMIT;
