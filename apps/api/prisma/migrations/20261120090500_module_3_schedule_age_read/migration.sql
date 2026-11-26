-- The exact-member helper checks age at the evaluation date through the existing Admin-only profile RLS.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT SELECT("dateOfBirth") ON public.student_profiles TO oak_enrollment_owner;
COMMIT;
