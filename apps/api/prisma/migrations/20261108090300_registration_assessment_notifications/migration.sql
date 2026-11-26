-- T023: Assessment notification delivery outcome recording and delivery context.
-- Owned by oak_registration_owner; executed by oak_runtime under verified Admin session.
BEGIN;

-- 1. Function to retrieve safe notification delivery context
CREATE OR REPLACE FUNCTION public.oak_assessment_delivery_context(
  p_delivery_id UUID,
  p_admin_id UUID
)
RETURNS TABLE (
  "deliveryId" UUID,
  "applicationId" UUID,
  kind TEXT,
  state TEXT,
  "eventVersion" INTEGER,
  "attemptCount" INTEGER,
  "idempotencyKey" TEXT,
  "recipientEmail" TEXT,
  "applicantName" TEXT,
  "startsAt" TIMESTAMPTZ(3),
  "endsAt" TIMESTAMPTZ(3),
  timezone TEXT,
  "decisionStatus" TEXT
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_admin_ok BOOLEAN;
BEGIN
  -- Verify caller is an eligible Admin
  IF NOT public.oak_registration_is_admin() OR public.oak_current_user_id() IS DISTINCT FROM p_admin_id THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    d.id AS "deliveryId",
    d."applicationId",
    d.kind::TEXT,
    d.state::TEXT,
    d."eventVersion",
    d."attemptCount",
    d."idempotencyKey",
    u.email AS "recipientEmail",
    COALESCE(u."displayName", 'Applicant') AS "applicantName",
    t."startsAt",
    t."endsAt",
    COALESCE(t.timezone, 'Asia/Manila') AS timezone,
    a.status::TEXT AS "decisionStatus"
  FROM public.email_deliveries d
  JOIN public.registration_applications a ON a.id = d."applicationId"
  JOIN public.users u ON u.id = a."userId"
  LEFT JOIN public.trial_assessments t ON t."applicationId" = a.id
  WHERE d.id = p_delivery_id
    AND d.kind IN ('TRIAL', 'RESULT');
END
$fn$;

-- 2. Function to atomically record notification delivery result
CREATE OR REPLACE FUNCTION public.oak_assessment_delivery_result(
  p_delivery_id UUID,
  p_admin_id UUID,
  p_provider_id TEXT,
  p_success BOOLEAN
)
RETURNS TABLE (
  outcome TEXT,
  "deliveryId" UUID,
  state TEXT,
  "attemptCount" INTEGER,
  "providerId" TEXT,
  "acceptedAt" TIMESTAMPTZ(3)
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  d public.email_deliveries%ROWTYPE;
  n TIMESTAMPTZ(3) := clock_timestamp();
  target_state public."RegistrationEmailState";
  target_reason TEXT := NULL;
  target_provider TEXT := NULL;
  target_accepted TIMESTAMPTZ(3) := NULL;
BEGIN
  -- Verify caller is an eligible Admin
  IF NOT public.oak_registration_is_admin() OR public.oak_current_user_id() IS DISTINCT FROM p_admin_id THEN
    RETURN QUERY SELECT 'FORBIDDEN'::TEXT, NULL::UUID, NULL::TEXT, NULL::INTEGER, NULL::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  -- Lock delivery row
  SELECT * INTO d FROM public.email_deliveries
    WHERE id = p_delivery_id AND kind IN ('TRIAL', 'RESULT')
    FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::TEXT, NULL::UUID, NULL::TEXT, NULL::INTEGER, NULL::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  -- If already SENT, return existing outcome (idempotent)
  IF d.state = 'SENT' THEN
    RETURN QUERY SELECT 'ALREADY_SENT'::TEXT, d.id, d.state::TEXT, d."attemptCount", d."providerId", d."acceptedAt";
    RETURN;
  END IF;

  IF p_success THEN
    target_state := 'SENT'::public."RegistrationEmailState";
    target_provider := p_provider_id;
    target_accepted := n;
  ELSE
    target_state := 'FAILED'::public."RegistrationEmailState";
    target_reason := 'PROVIDER_UNAVAILABLE';
  END IF;

  UPDATE public.email_deliveries
  SET state = target_state,
      "providerId" = target_provider,
      "acceptedAt" = target_accepted,
      "reasonCode" = target_reason,
      "attemptCount" = d."attemptCount" + 1,
      "updatedAt" = n
  WHERE id = p_delivery_id;

  RETURN QUERY SELECT 'OK'::TEXT, d.id, target_state::TEXT, d."attemptCount" + 1, target_provider, target_accepted;
END
$fn$;

-- 3. Set ownership and execution privileges
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
DO $functions$
DECLARE f RECORD; api_role TEXT;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname IN ('oak_assessment_delivery_context', 'oak_assessment_delivery_result') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.signature);
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f.signature, api_role);
      END IF;
    END LOOP;
    EXECUTE format('ALTER FUNCTION %s OWNER TO oak_registration_owner', f.signature);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO oak_runtime', f.signature);
  END LOOP;
END
$functions$;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;

COMMIT;
