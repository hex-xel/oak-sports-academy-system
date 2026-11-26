BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $role$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'oak_reminder_worker') THEN
    CREATE ROLE oak_reminder_worker NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'oak_reminder_worker'
    AND (rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
    OR EXISTS (SELECT FROM pg_auth_members WHERE member = 'oak_reminder_worker'::regrole)
    OR pg_has_role('oak_runtime', 'oak_reminder_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'Unexpected reminder worker role configuration';
  END IF;
END
$role$;
GRANT USAGE ON SCHEMA public TO oak_reminder_worker;
GRANT SELECT(email) ON public.users TO oak_enrollment_owner;
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;

CREATE TABLE public.enrollment_reminder_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL,
  approved_at timestamptz NOT NULL,
  state public."RegistrationEmailState" NOT NULL DEFAULT 'PENDING',
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  created_at timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  next_attempt_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  lease_id uuid,
  provider_id varchar(255),
  UNIQUE (application_id, approved_at)
);
ALTER TABLE public.enrollment_reminder_deliveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.enrollment_reminder_deliveries FROM PUBLIC, oak_runtime, oak_reminder_worker;

CREATE FUNCTION public.oak_claim_enrollment_reminder(p_test_recipient text)
RETURNS TABLE(delivery_id uuid, claim_id uuid, recipient text, deadline timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  checked timestamptz := statement_timestamp();
  candidate record;
  lease uuid := gen_random_uuid();
BEGIN
  -- Retire interrupted final attempts without reopening their delivery.
  UPDATE public.enrollment_reminder_deliveries d
  SET state = 'FAILED', lease_id = NULL
  WHERE d.id IN (
    SELECT expired.id FROM public.enrollment_reminder_deliveries expired
    WHERE expired.state = 'PENDING' AND expired.lease_id IS NOT NULL
      AND expired.next_attempt_at <= checked AND (expired.attempts = 3
        OR expired.approved_at <= checked - interval '168 hours'
        OR expired.created_at <= checked - interval '23 hours')
    ORDER BY expired.next_attempt_at, expired.id LIMIT 10 FOR UPDATE SKIP LOCKED
  );

  -- Lock one application so concurrent workers cannot claim the same approval.
  SELECT a.id, a."approvedAt" AS approved_at, u.email
  INTO candidate
  FROM public.registration_applications a
  JOIN public.users u ON u.id = a."userId" AND u.role = 'STUDENT' AND u.status = 'ACTIVE'
    AND u."emailVerifiedAt" IS NOT NULL
  LEFT JOIN public.enrollment_reminder_deliveries d
    ON d.application_id = a.id AND d.approved_at = a."approvedAt"
  WHERE a.stage = 'SUBMITTED' AND a.status = 'APPROVED'
    AND a."approvedAt" > checked - interval '168 hours'
    AND a."approvedAt" <= checked - interval '144 hours'
    AND (p_test_recipient IS NULL OR lower(u.email) = lower(p_test_recipient))
    AND NOT EXISTS (SELECT FROM public.student_enrollments e WHERE e."userId" = a."userId")
    AND NOT EXISTS (SELECT FROM public.enrollment_payments p
      JOIN public.enrollment_checkouts c ON c.id = p."checkoutId"
      WHERE p."userId" = a."userId" AND c."applicationId" = a.id AND p.status = 'PENDING')
    AND (d.id IS NULL OR (d.state <> 'SENT' AND d.attempts < 3
      AND d.next_attempt_at <= checked AND d.created_at > checked - interval '23 hours'))
  ORDER BY a."approvedAt", a.id LIMIT 1 FOR UPDATE OF a SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;

  RETURN QUERY
    INSERT INTO public.enrollment_reminder_deliveries AS d
      (application_id, approved_at, attempts, next_attempt_at, lease_id)
    VALUES (candidate.id, candidate.approved_at, 1, checked + interval '1 minute', lease)
    ON CONFLICT (application_id, approved_at) DO UPDATE
      SET attempts = d.attempts + 1, state = 'PENDING',
        next_attempt_at = checked + interval '1 minute', lease_id = lease
      WHERE d.state <> 'SENT' AND d.attempts < 3 AND d.next_attempt_at <= checked
    RETURNING d.id, d.lease_id, candidate.email::text, candidate.approved_at + interval '168 hours';
END
$fn$;

CREATE FUNCTION public.oak_record_enrollment_reminder(p_id uuid, p_lease uuid, p_provider text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  UPDATE public.enrollment_reminder_deliveries d
  SET state = CASE WHEN p_provider IS NULL THEN 'FAILED' ELSE 'SENT' END::public."RegistrationEmailState",
    provider_id = p_provider, lease_id = NULL
  WHERE d.id = p_id AND d.lease_id = p_lease AND d.state = 'PENDING';
  RETURN FOUND;
END
$fn$;

REVOKE ALL ON FUNCTION public.oak_claim_enrollment_reminder(text),
  public.oak_record_enrollment_reminder(uuid, uuid, text) FROM PUBLIC, oak_runtime;
DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role') LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.enrollment_reminder_deliveries FROM %I', platform_role);
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_claim_enrollment_reminder(text), public.oak_record_enrollment_reminder(uuid, uuid, text) FROM %I', platform_role);
  END LOOP;
END
$acl$;
GRANT EXECUTE ON FUNCTION public.oak_claim_enrollment_reminder(text),
  public.oak_record_enrollment_reminder(uuid, uuid, text) TO oak_reminder_worker;
CREATE OR REPLACE FUNCTION public.oak_admin_delivery_history(
  p_before timestamptz, p_id uuid, p_kind text, p_limit integer, p_filter_kind text, p_filter_state text
) RETURNS TABLE(id uuid, "sourceId" uuid, kind text, state text, "createdAt" timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NOT EXISTS (SELECT FROM public.users u WHERE u.id = public.oak_current_user_id()
    AND u.role = 'ADMIN' AND u.status = 'ACTIVE') THEN
    RAISE EXCEPTION 'Admin required' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'Invalid page size' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT list.id, list.source_id, list.kind, list.state, list.created_at
  FROM (
    SELECT d.id, d."applicationId" AS source_id, d.kind::text, d.state::text, d."createdAt" AS created_at
    FROM public.email_deliveries d WHERE d.kind IN ('TRIAL', 'RESULT')
    UNION ALL
    SELECT d.id, o."paymentId", 'PAYMENT', d.state::text, d."createdAt"
    FROM public.payment_outcome_deliveries d JOIN public.payment_outcomes o ON o.id = d."outcomeId"
    UNION ALL
    SELECT r.id, r.application_id, 'ENROLLMENT_REMINDER', r.state::text, r.created_at
    FROM public.enrollment_reminder_deliveries r
  ) list
  WHERE (p_before IS NULL OR (list.created_at, list.id, list.kind) < (p_before, p_id, p_kind)) AND (p_filter_kind IS NULL OR list.kind = p_filter_kind) AND (p_filter_state IS NULL OR list.state = p_filter_state)
  ORDER BY list.created_at DESC, list.id DESC, list.kind DESC
  LIMIT p_limit + 1;
END
$fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
