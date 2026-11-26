BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE OR REPLACE FUNCTION public.oak_own_belt_evaluation_application(p_submit boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  actor uuid := public.oak_current_user_id();
  enrollment uuid;
  student_type text;
  eligible boolean := false;
  pending public.belt_evaluation_applications;
  reviewed public.belt_evaluation_applications;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = actor AND role = 'STUDENT') THEN
    RAISE EXCEPTION 'Student session required' USING ERRCODE = '42501';
  END IF;

  IF p_submit THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:' || actor::text, 0));
  END IF;

  SELECT e.id, a."studentType"::text INTO enrollment, student_type
  FROM public.student_enrollments e
  JOIN public.registration_applications a ON a.id = e."applicationId" AND a."userId" = actor
  WHERE e."userId" = actor AND a.status = 'ENROLLED' AND a.stage = 'SUBMITTED';

  IF enrollment IS NOT NULL THEN
    eligible := student_type = 'EXPERIENCED'
      OR (student_type = 'NEW_WHITE_BELT'
        AND coalesce((public.oak_module_3_read(actor)->>'eligible')::boolean, false));
  END IF;

  SELECT * INTO reviewed FROM public.belt_evaluation_applications b
  WHERE student_type='NEW_WHITE_BELT' AND b.student_id=actor AND b.enrollment_id=enrollment AND b.reviewed_at IS NOT NULL
   AND b.submitted_at>coalesce((SELECT max(v."recordedAt") FROM public.module_3_evaluations v WHERE v."userId"=actor),'-infinity'::timestamptz)
  ORDER BY b.submitted_at DESC,b.id DESC LIMIT 1;
  IF reviewed.id IS NOT NULL THEN eligible:=false; END IF;
  SELECT * INTO pending FROM public.belt_evaluation_applications
  WHERE student_id = actor AND reviewed_at IS NULL;

  IF p_submit AND pending.id IS NULL THEN
    IF NOT eligible THEN RETURN NULL; END IF;

    INSERT INTO public.belt_evaluation_applications (enrollment_id, student_id)
    VALUES (enrollment, actor)
    ON CONFLICT (student_id) WHERE reviewed_at IS NULL DO NOTHING
    RETURNING * INTO pending;

    IF pending.id IS NULL THEN
      SELECT * INTO pending FROM public.belt_evaluation_applications
      WHERE student_id = actor AND reviewed_at IS NULL;
    END IF;
    IF pending.id IS NULL THEN RETURN NULL; END IF;
  END IF;

  RETURN jsonb_build_object('eligible', eligible, 'reviewed',CASE WHEN pending.id IS NULL AND reviewed.id IS NOT NULL THEN jsonb_build_object('id',reviewed.id,'reviewedAt',reviewed.reviewed_at) END,'pending',
    CASE WHEN pending.id IS NOT NULL THEN
      jsonb_build_object('id', pending.id, 'submittedAt', pending.submitted_at)
    END);
END
$fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
