-- Feature 003 T004: approved Students use ordinary live session identity,
-- not the pending-applicant capability. Existing Admin/applicant policies remain.
BEGIN;

-- oak_runtime already has SELECT grants from registration foundation. Add only
-- row visibility; no write privilege, definer function or public API-role grant.
CREATE POLICY student_home_application_self_read
ON public.registration_applications FOR SELECT TO oak_runtime
USING (
  stage = 'SUBMITTED'
  AND "userId" = (SELECT public.oak_current_user_id())
  AND EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = (SELECT public.oak_current_user_id()) AND u.role = 'STUDENT'
  )
);

CREATE POLICY student_home_profile_self_read
ON public.student_profiles FOR SELECT TO oak_runtime
USING (
  EXISTS (
    SELECT 1 FROM public.registration_applications a
    WHERE a.id = "applicationId"
      AND a.stage = 'SUBMITTED'
      AND a."userId" = (SELECT public.oak_current_user_id())
  )
  AND EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = (SELECT public.oak_current_user_id()) AND u.role = 'STUDENT'
  )
);

COMMIT;
