BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;

CREATE FUNCTION public.oak_admin_training_queues(p_after uuid, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  actor uuid := public.oak_current_user_id();
  checked timestamptz(3) := statement_timestamp();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = actor AND role = 'ADMIN') THEN
    RAISE EXCEPTION 'Administrator session required' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 0 AND 51 THEN
    RAISE EXCEPTION 'Invalid page size' USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH due AS (
      SELECT u.id AS "studentId", e."applicationId", g."endsAt",
        g."usedSessions" = g."totalSessions" AS exhausted
      FROM public.enrollment_current_package ptr
      JOIN public.package_entitlements g ON g.id = ptr."entitlementId"
        AND g."enrollmentId" = ptr."enrollmentId" AND g."userId" = ptr."userId" AND g."cycleNumber" = ptr."cycleNumber"
      JOIN public.student_enrollments e ON e.id = ptr."enrollmentId" AND e."userId" = ptr."userId"
      JOIN public.users u ON u.id = e."userId" AND u.role = 'STUDENT'
        AND u.status = 'ACTIVE' AND u."emailVerifiedAt" IS NOT NULL
      JOIN public.registration_applications app ON app.id = e."applicationId"
        AND app."userId" = u.id AND app.stage = 'SUBMITTED' AND app.status IN ('APPROVED', 'ENROLLED')
      LEFT JOIN public.renewal_activations a ON a."successorId" = g.id
        AND a."enrollmentId" = e.id AND a."userId" = u.id
      JOIN public.enrollment_payments pay ON pay.id = CASE WHEN g.kind = 'FIRST' THEN e."paymentId" ELSE a."paymentId" END
        AND pay."userId" = u.id AND pay.status = 'CONFIRMED' AND pay.purpose = g.kind
      JOIN public.enrollment_checkouts c ON c.id = pay."checkoutId" AND c."userId" = u.id AND c.purpose = g.kind
      JOIN public.student_profiles profile ON profile."applicationId" = e."applicationId"
      WHERE g."endsAt" <= checked OR g."usedSessions" = g."totalSessions"
    ), page AS (
      SELECT * FROM due WHERE p_after IS NULL OR "studentId" > p_after
      ORDER BY "studentId" LIMIT p_limit
    )
    SELECT jsonb_build_object(
      'dueRenewals', (SELECT count(*) FROM due),
      'pendingBeltApplications', (SELECT count(*)
        FROM public.belt_evaluation_applications r
        JOIN public.student_enrollments e ON e.id = r.enrollment_id
        JOIN public.registration_applications app ON app.id = e."applicationId"
        JOIN public.student_profiles profile ON profile."applicationId" = app.id
        WHERE r.reviewed_at IS NULL),
      'items', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'studentId', page."studentId",
          'studentName', concat_ws(' ', profile."firstName", profile.surname),
          'endsAt', page."endsAt",
          'exhausted', page.exhausted,
          'expired', page."endsAt" <= checked,
          'hasPendingPayment', EXISTS (SELECT 1 FROM public.enrollment_payments payment
            WHERE payment."userId" = page."studentId" AND payment.status = 'PENDING')
        ) ORDER BY page."studentId")
        FROM page JOIN public.student_profiles profile ON profile."applicationId" = page."applicationId"
      ), '[]'::jsonb)
    )
  );
END
$fn$;
REVOKE ALL ON FUNCTION public.oak_admin_training_queues(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_admin_training_queues(uuid, integer) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_admin_training_queues(uuid, integer) FROM %I', platform_role);
  END LOOP;
END
$acl$;
COMMIT;
