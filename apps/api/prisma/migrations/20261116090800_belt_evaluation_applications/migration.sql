BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.belt_evaluation_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid NOT NULL,
  student_id uuid NOT NULL,
  submitted_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  reviewed_at timestamptz(3),
  FOREIGN KEY (enrollment_id, student_id) REFERENCES public.student_enrollments (id, "userId") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX belt_evaluation_one_pending
  ON public.belt_evaluation_applications (student_id) WHERE reviewed_at IS NULL;
CREATE INDEX belt_evaluation_pending_order
  ON public.belt_evaluation_applications (submitted_at, id) WHERE reviewed_at IS NULL;

ALTER TABLE public.belt_evaluation_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.belt_evaluation_applications FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.belt_evaluation_applications FROM PUBLIC, oak_runtime;
GRANT SELECT, INSERT ON public.belt_evaluation_applications TO oak_enrollment_owner;
CREATE POLICY belt_evaluation_owner_read ON public.belt_evaluation_applications
  FOR SELECT TO oak_enrollment_owner USING (true);
CREATE POLICY belt_evaluation_owner_submit ON public.belt_evaluation_applications
  FOR INSERT TO oak_enrollment_owner WITH CHECK (student_id = public.oak_current_user_id() AND reviewed_at IS NULL);

GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_own_belt_evaluation_application(p_submit boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  actor uuid := public.oak_current_user_id();
  enrollment uuid;
  student_type text;
  eligible boolean := false;
  pending public.belt_evaluation_applications;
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

  RETURN jsonb_build_object('eligible', eligible, 'pending',
    CASE WHEN pending.id IS NOT NULL THEN
      jsonb_build_object('id', pending.id, 'submittedAt', pending.submitted_at)
    END);
END
$fn$;

CREATE FUNCTION public.oak_admin_belt_evaluation_applications(p_after uuid, p_limit integer)
RETURNS TABLE (id uuid, "studentId" uuid, "studentName" text, "studentType" text, "submittedAt" timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE actor uuid := public.oak_current_user_id();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE users.id = actor AND role = 'ADMIN') THEN
    RAISE EXCEPTION 'Administrator session required' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 51 THEN
    RAISE EXCEPTION 'Invalid page size' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
    SELECT r.id, r.student_id, concat_ws(' ', p."firstName", p.surname),
      a."studentType"::text, r.submitted_at
    FROM public.belt_evaluation_applications r
    JOIN public.student_enrollments e ON e.id = r.enrollment_id
    JOIN public.registration_applications a ON a.id = e."applicationId"
    JOIN public.student_profiles p ON p."applicationId" = a.id
    WHERE r.reviewed_at IS NULL AND (
      p_after IS NULL OR (r.submitted_at, r.id) > (
        SELECT anchor.submitted_at, anchor.id
        FROM public.belt_evaluation_applications anchor WHERE anchor.id = p_after
      )
    )
    ORDER BY r.submitted_at, r.id LIMIT p_limit;
END
$fn$;

REVOKE ALL ON FUNCTION public.oak_admin_belt_evaluation_applications(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.oak_own_belt_evaluation_application(boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_admin_belt_evaluation_applications(uuid, integer) TO oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_own_belt_evaluation_application(boolean) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_admin_belt_evaluation_applications(uuid, integer) FROM %I', platform_role);
    EXECUTE format('REVOKE ALL ON TABLE public.belt_evaluation_applications FROM %I', platform_role);
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_own_belt_evaluation_application(boolean) FROM %I', platform_role);
  END LOOP;
END
$acl$;
COMMIT;
