BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;

CREATE FUNCTION public.oak_admin_students(
  p_student uuid, p_cursor uuid, p_limit integer, p_search text, p_type text
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  actor uuid := public.oak_current_user_id();
  items jsonb;
  next_id uuid;
BEGIN
  IF actor IS NULL OR NOT EXISTS (
    SELECT FROM public.users WHERE id = actor AND role = 'ADMIN' AND status = 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'Admin required' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50
    OR (p_search IS NOT NULL AND char_length(btrim(p_search)) NOT BETWEEN 1 AND 80)
    OR (p_type IS NOT NULL AND p_type NOT IN ('NEW_WHITE_BELT', 'EXPERIENCED')) THEN
    RAISE EXCEPTION 'Invalid directory query' USING ERRCODE = '22023';
  END IF;

  -- Bound the directory before looking up the current paid cycle and promotion.
  WITH candidates AS MATERIALIZED (
    SELECT u.id, e.id AS enrollment_id, a.id AS registration_id, a."studentType" AS student_type,
      coalesce(nullif(btrim(concat_ws(' ', p."firstName", p.surname)), ''),
        nullif(btrim(u."displayName"), ''), 'Student') AS name
    FROM public.student_enrollments e
    JOIN public.users u ON u.id = e."userId" AND u.role = 'STUDENT'
    JOIN public.registration_applications a ON a.id = e."applicationId" AND a."userId" = u.id
      AND a.stage = 'SUBMITTED' AND a.status IN ('APPROVED', 'ENROLLED')
    JOIN public.enrollment_payments first_payment ON first_payment.id = e."paymentId"
      AND first_payment."userId" = u.id AND first_payment.purpose = 'FIRST' AND first_payment.status = 'CONFIRMED'
    LEFT JOIN public.student_profiles p ON p."applicationId" = a.id
    WHERE (p_student IS NULL OR u.id = p_student)
      AND (p_cursor IS NULL OR u.id > p_cursor)
      AND (p_type IS NULL OR a."studentType"::text = p_type)
      AND (p_search IS NULL OR strpos(lower(concat_ws(' ', p."firstName", p.surname, u."displayName")), lower(btrim(p_search))) > 0)
    ORDER BY u.id LIMIT p_limit + 1
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'studentId', c.id, 'registrationId', c.registration_id, 'name', c.name, 'studentType', c.student_type,
    'belt', CASE WHEN promo.id IS NOT NULL THEN 'Yellow Belt' END,
    'promotedAt', CASE WHEN promo.id IS NOT NULL THEN to_char(promo."promotedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
    'package', CASE WHEN checkout.id IS NOT NULL THEN jsonb_build_object(
      'offerCode', checkout."offerCode",
      'remainingSessions', paid."totalSessions" - paid."usedSessions",
      'status', CASE WHEN statement_timestamp() >= paid."endsAt" THEN 'expired'
        WHEN statement_timestamp() < paid."startsAt" THEN 'not-started' ELSE 'active' END
    ) END
  ) ORDER BY c.id), '[]'::jsonb) INTO items
  FROM candidates c
  LEFT JOIN LATERAL public.oak_schedule_paid_source(c.id) paid ON paid."enrollmentId" = c.enrollment_id
  LEFT JOIN public.enrollment_checkouts checkout ON checkout.id = paid.checkout_id AND checkout."userId" = c.id
  LEFT JOIN public.yellow_belt_promotions promo ON promo."enrollmentId" = c.enrollment_id AND promo."userId" = c.id;

  IF jsonb_array_length(items) > p_limit THEN
    next_id := (items->(p_limit - 1)->>'studentId')::uuid;
    items := items - p_limit;
  END IF;
  RETURN jsonb_build_object('items', items, 'nextCursor', next_id);
END
$fn$;

REVOKE ALL ON FUNCTION public.oak_admin_students(uuid, uuid, integer, text, text) FROM PUBLIC, oak_runtime;
DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_admin_students(uuid, uuid, integer, text, text) FROM %I', platform_role);
  END LOOP;
END
$acl$;
GRANT EXECUTE ON FUNCTION public.oak_admin_students(uuid, uuid, integer, text, text) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
