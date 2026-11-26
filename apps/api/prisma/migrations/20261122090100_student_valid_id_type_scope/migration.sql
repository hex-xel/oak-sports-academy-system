-- The own-ID reader needs ID type metadata, not contact/guardian details.
BEGIN;
SET LOCAL lock_timeout='5s';
GRANT SELECT ("applicationId","validIdType") ON public.student_profiles TO oak_registration_owner;
CREATE POLICY student_valid_id_type_read ON public.student_profiles FOR SELECT TO oak_registration_owner
 USING(EXISTS(SELECT 1 FROM public.registration_applications a
  WHERE a.id=student_profiles."applicationId" AND a."currentUserId"=public.oak_current_user_id()
    AND a."userId"=public.oak_current_user_id() AND a.stage='SUBMITTED'));
COMMIT;
