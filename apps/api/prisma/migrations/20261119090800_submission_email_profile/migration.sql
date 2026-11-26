BEGIN;
-- The receipt sender runs as the verified applicant, while the existing owner
-- SELECT policy is Admin-only. Limit this additional read to the current proof.
CREATE POLICY registration_submission_email_profile_select ON public.student_profiles
  FOR SELECT TO oak_registration_owner
  USING ("applicationId" = public.oak_current_registration_id(true));
COMMIT;
