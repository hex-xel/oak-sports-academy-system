BEGIN;

-- The Student Home SELECT policy already covers the same submitted row.
GRANT UPDATE (mobile, "houseAndLot", barangay, municipality, province,
  "guardianName", "guardianRelationship", "guardianOccupation", "guardianContact")
ON public.student_profiles TO oak_runtime;

CREATE POLICY student_profile_self_update
ON public.student_profiles FOR UPDATE TO oak_runtime
USING (
  EXISTS (SELECT 1 FROM public.registration_applications a
    WHERE a.id = "applicationId" AND a.stage = 'SUBMITTED'
      AND a."userId" = (SELECT public.oak_current_user_id()))
  AND EXISTS (SELECT 1 FROM public.users u
    WHERE u.id = (SELECT public.oak_current_user_id())
      AND u.role = 'STUDENT' AND u.status = 'ACTIVE')
)
WITH CHECK (
  EXISTS (SELECT 1 FROM public.registration_applications a
    WHERE a.id = "applicationId" AND a.stage = 'SUBMITTED'
      AND a."userId" = (SELECT public.oak_current_user_id()))
  AND EXISTS (SELECT 1 FROM public.users u
    WHERE u.id = (SELECT public.oak_current_user_id())
      AND u.role = 'STUDENT' AND u.status = 'ACTIVE')
);

COMMIT;
