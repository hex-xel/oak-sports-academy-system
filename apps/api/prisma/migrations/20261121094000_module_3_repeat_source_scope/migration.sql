BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE OR REPLACE FUNCTION public.oak_module_3_repeat_source(p_student uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); result uuid;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL
  AND (role='ADMIN' OR (role='STUDENT' AND id=p_student))) THEN RAISE EXCEPTION 'Authorized session required' USING ERRCODE='42501'; END IF;
 SELECT a.id INTO result FROM public.module_checklist_attempts a
 JOIN public.module_checklist_appointments bound ON bound."attemptId"=a.id AND bound."studentId"=p_student
 JOIN public.module_3_evaluations v ON v.id=bound."evaluationId" AND v."userId"=p_student
 JOIN LATERAL(SELECT c.choice FROM public.module_checklist_choices c WHERE c."attemptId"=a.id AND c."studentId"=p_student ORDER BY c.version DESC LIMIT 1) selected ON selected.choice='repeat'
 WHERE a.module=3 AND a."studentId"=p_student
  AND NOT EXISTS(SELECT 1 FROM public.module_checklist_attempts newer WHERE newer."studentId"=p_student AND (newer."recordedAt",newer.id)>(a."recordedAt",a.id))
  AND NOT EXISTS(SELECT 1 FROM public.module_3_evaluations newer WHERE newer."userId"=p_student AND newer.attempt>v.attempt)
  AND NOT EXISTS(SELECT 1 FROM public.yellow_belt_promotions WHERE "userId"=p_student)
  AND EXISTS(SELECT 1 FROM public.enrollment_current_package ptr
   JOIN public.package_entitlements g ON g.id=ptr."entitlementId" AND g."enrollmentId"=ptr."enrollmentId" AND g."userId"=ptr."userId" AND g."cycleNumber"=ptr."cycleNumber"
   JOIN public.student_enrollments e ON e.id=ptr."enrollmentId" AND e."userId"=p_student
   LEFT JOIN public.renewal_activations activation ON activation."successorId"=g.id AND activation."userId"=p_student
   JOIN public.enrollment_payments payment ON payment.id=CASE WHEN g.kind='FIRST' THEN e."paymentId" ELSE activation."paymentId" END AND payment."userId"=p_student AND payment.status='CONFIRMED' AND payment.purpose=g.kind
   JOIN public.enrollment_checkouts paid ON paid.id=payment."checkoutId" AND paid."userId"=p_student AND paid.purpose=g.kind
   WHERE ptr."userId"=p_student AND paid."studentType"='NEW_WHITE_BELT');
 RETURN result;
END $fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
