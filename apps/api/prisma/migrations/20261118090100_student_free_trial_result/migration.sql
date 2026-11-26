BEGIN;
CREATE POLICY free_trial_result_student_read ON public.free_trial_assessment_results
  FOR SELECT TO oak_runtime USING (
    EXISTS (SELECT 1 FROM public.registration_applications a
      WHERE a.id = application_id AND a.stage = 'SUBMITTED'
        AND a.status IN ('APPROVED', 'ENROLLED')
        AND a."userId" = (SELECT public.oak_current_user_id()))
    AND EXISTS (SELECT 1 FROM public.users u
      WHERE u.id = (SELECT public.oak_current_user_id())
        AND u.role = 'STUDENT' AND u.status = 'ACTIVE')
  );
COMMIT;
