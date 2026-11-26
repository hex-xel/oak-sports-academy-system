-- T022: Versioned trial scheduling and assessment transitions.
-- Owned by oak_registration_owner; executed by oak_runtime under verified Admin session.
BEGIN;

-- 1. Grant oak_registration_owner required privileges on trial_assessments
GRANT SELECT, INSERT, UPDATE ON public.trial_assessments TO oak_registration_owner;
CREATE POLICY registration_trial_owner_insert ON public.trial_assessments FOR INSERT TO oak_registration_owner WITH CHECK (true);
CREATE POLICY registration_trial_owner_update ON public.trial_assessments FOR UPDATE TO oak_registration_owner USING (true) WITH CHECK (true);

-- 2. Allow oak_registration_owner to activate approved student accounts
GRANT UPDATE (status, "updatedAt") ON public.users TO oak_registration_owner;
CREATE POLICY registration_approve_user ON public.users FOR UPDATE TO oak_registration_owner
  USING (role = 'STUDENT')
  WITH CHECK (role = 'STUDENT');

-- 3. Atomic trial scheduling / rescheduling function
CREATE OR REPLACE FUNCTION public.oak_assessment_schedule_trial(
  p_application_id UUID,
  p_operation_id UUID,
  p_version INTEGER,
  p_starts_at TIMESTAMPTZ(3),
  p_ends_at TIMESTAMPTZ(3),
  p_capacity INTEGER,
  p_admin_id UUID
)
RETURNS TABLE (
  outcome TEXT,
  "trialId" UUID,
  "newVersion" INTEGER,
  "startsAt" TIMESTAMPTZ(3),
  "endsAt" TIMESTAMPTZ(3),
  "deliveryId" UUID
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  app public.registration_applications%ROWTYPE;
  existing_trial public.trial_assessments%ROWTYPE;
  trial_id UUID;
  trial_version INTEGER;
  app_version INTEGER;
  delivery_id UUID;
  idempotency_key TEXT;
  n TIMESTAMPTZ(3) := clock_timestamp();
BEGIN
  -- Verify caller is an eligible Admin
  IF NOT public.oak_registration_is_admin() OR public.oak_current_user_id() IS DISTINCT FROM p_admin_id THEN
    RETURN QUERY SELECT 'FORBIDDEN'::TEXT, NULL::UUID, NULL::INTEGER, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::UUID;
    RETURN;
  END IF;

  -- Lock application
  SELECT a.* INTO app FROM public.registration_applications a WHERE a.id = p_application_id FOR UPDATE;
  IF NOT FOUND OR app.stage <> 'SUBMITTED' THEN
    RETURN QUERY SELECT 'NOT_FOUND'::TEXT, NULL::UUID, NULL::INTEGER, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::UUID;
    RETURN;
  END IF;

  -- Verify version and status
  IF app.version <> p_version OR app.status NOT IN ('NEW', 'FREE_TRIAL_SCHEDULED') THEN
    RETURN QUERY SELECT 'CONFLICT'::TEXT, NULL::UUID, NULL::INTEGER, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::UUID;
    RETURN;
  END IF;

  -- Verify trial parameters
  IF p_ends_at <= p_starts_at OR p_capacity <= 0 OR p_operation_id IS NULL THEN
    RETURN QUERY SELECT 'INVALID'::TEXT, NULL::UUID, NULL::INTEGER, NULL::TIMESTAMPTZ, NULL::TIMESTAMPTZ, NULL::UUID;
    RETURN;
  END IF;

  -- Check idempotency
  SELECT t.* INTO existing_trial FROM public.trial_assessments t
    WHERE t."applicationId" = p_application_id AND t."operationId" = p_operation_id;
  IF FOUND THEN
    SELECT d.id INTO delivery_id FROM public.email_deliveries d
      WHERE d."applicationId" = p_application_id AND d."operationId" = p_operation_id;
    RETURN QUERY SELECT 'OK'::TEXT, existing_trial.id, app.version, existing_trial."startsAt", existing_trial."endsAt", delivery_id;
    RETURN;
  END IF;

  -- Upsert trial assessment
  SELECT t.* INTO existing_trial FROM public.trial_assessments t WHERE t."applicationId" = p_application_id;
  IF FOUND THEN
    trial_id := existing_trial.id;
    trial_version := existing_trial.version + 1;
    UPDATE public.trial_assessments
      SET version = trial_version, "startsAt" = p_starts_at, "endsAt" = p_ends_at,
          capacity = p_capacity, "scheduledBy" = p_admin_id, "operationId" = p_operation_id,
          "updatedAt" = n
      WHERE id = trial_id;
  ELSE
    trial_id := gen_random_uuid();
    trial_version := 1;
    INSERT INTO public.trial_assessments
      (id, "applicationId", "operationId", version, "startsAt", "endsAt", timezone, capacity, "scheduledBy", "createdAt", "updatedAt")
      VALUES
      (trial_id, p_application_id, p_operation_id, 1, p_starts_at, p_ends_at, 'Asia/Manila', p_capacity, p_admin_id, n, n);
  END IF;

  -- Update application status and version
  app_version := app.version + 1;
  UPDATE public.registration_applications
    SET status = 'FREE_TRIAL_SCHEDULED', version = app_version, "updatedAt" = n
    WHERE id = p_application_id;

  -- Insert trial delivery intent
  delivery_id := gen_random_uuid();
  idempotency_key := 'trial-' || p_application_id::TEXT || '-' || trial_version::TEXT;
  INSERT INTO public.email_deliveries
    (id, "applicationId", "operationId", kind, "eventVersion", state, "idempotencyKey", "createdAt", "updatedAt")
    VALUES
    (delivery_id, p_application_id, p_operation_id, 'TRIAL', trial_version, 'PENDING', idempotency_key, n, n);

  RETURN QUERY SELECT 'OK'::TEXT, trial_id, app_version, p_starts_at, p_ends_at, delivery_id;
END
$fn$;

-- 4. Atomic assessment decision function (Approve / Reject)
CREATE OR REPLACE FUNCTION public.oak_assessment_decide(
  p_application_id UUID,
  p_operation_id UUID,
  p_version INTEGER,
  p_decision TEXT,
  p_admin_id UUID
)
RETURNS TABLE (
  outcome TEXT,
  "newStatus" TEXT,
  "newVersion" INTEGER,
  "deliveryId" UUID
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  app public.registration_applications%ROWTYPE;
  existing_trial public.trial_assessments%ROWTYPE;
  existing_delivery public.email_deliveries%ROWTYPE;
  app_version INTEGER;
  delivery_id UUID;
  idempotency_key TEXT;
  n TIMESTAMPTZ(3) := clock_timestamp();
  target_status public."RegistrationStatus";
BEGIN
  -- Verify caller is an eligible Admin
  IF NOT public.oak_registration_is_admin() OR public.oak_current_user_id() IS DISTINCT FROM p_admin_id THEN
    RETURN QUERY SELECT 'FORBIDDEN'::TEXT, NULL::TEXT, NULL::INTEGER, NULL::UUID;
    RETURN;
  END IF;

  -- Validate decision input
  IF p_decision NOT IN ('APPROVE', 'REJECT') OR p_operation_id IS NULL THEN
    RETURN QUERY SELECT 'INVALID'::TEXT, NULL::TEXT, NULL::INTEGER, NULL::UUID;
    RETURN;
  END IF;

  -- Lock application
  SELECT a.* INTO app FROM public.registration_applications a WHERE a.id = p_application_id FOR UPDATE;
  IF NOT FOUND OR app.stage <> 'SUBMITTED' THEN
    RETURN QUERY SELECT 'NOT_FOUND'::TEXT, NULL::TEXT, NULL::INTEGER, NULL::UUID;
    RETURN;
  END IF;

  -- Check idempotency: repeat request with same operationId returns original outcome
  SELECT d.* INTO existing_delivery FROM public.email_deliveries d
    WHERE d."applicationId" = p_application_id AND d."operationId" = p_operation_id;
  IF FOUND THEN
    RETURN QUERY SELECT 'OK'::TEXT, app.status::TEXT, app.version, existing_delivery.id;
    RETURN;
  END IF;

  -- Verify current version and non-terminal status
  IF app.version <> p_version OR app.status IN ('APPROVED', 'REJECTED', 'ENROLLED') THEN
    RETURN QUERY SELECT 'CONFLICT'::TEXT, NULL::TEXT, NULL::INTEGER, NULL::UUID;
    RETURN;
  END IF;

  -- Business constraint: Approval is permitted ONLY after a trial assessment has been scheduled
  IF p_decision = 'APPROVE' THEN
    IF app.status <> 'FREE_TRIAL_SCHEDULED' OR NOT EXISTS (
      SELECT 1 FROM public.trial_assessments t WHERE t."applicationId" = p_application_id
    ) THEN
      RETURN QUERY SELECT 'CONFLICT'::TEXT, NULL::TEXT, NULL::INTEGER, NULL::UUID;
      RETURN;
    END IF;
  END IF;

  app_version := app.version + 1;
  target_status := CASE WHEN p_decision = 'APPROVE' THEN 'APPROVED'::public."RegistrationStatus"
                        ELSE 'REJECTED'::public."RegistrationStatus" END;

  -- Commit decision on application
  IF p_decision = 'APPROVE' THEN
    UPDATE public.registration_applications
      SET status = target_status, "approvedAt" = n, version = app_version, "updatedAt" = n
      WHERE id = p_application_id;

    -- Activate student account atomically
    UPDATE public.users
      SET status = 'ACTIVE', "updatedAt" = n
      WHERE id = app."userId" AND role = 'STUDENT' AND status = 'PENDING_APPROVAL';
  ELSE
    UPDATE public.registration_applications
      SET status = target_status, "rejectedAt" = n, version = app_version, "updatedAt" = n
      WHERE id = p_application_id;
    -- Rejected account stays non-ACTIVE (PENDING_APPROVAL) so student login remains denied
  END IF;

  -- Record completion on trial_assessments if present
  UPDATE public.trial_assessments
    SET "completedAt" = n, "decidedBy" = p_admin_id, "decisionOperationId" = p_operation_id, "updatedAt" = n
    WHERE "applicationId" = p_application_id;

  -- Insert result delivery intent
  delivery_id := gen_random_uuid();
  idempotency_key := 'result-' || p_application_id::TEXT || '-' || app_version::TEXT;
  INSERT INTO public.email_deliveries
    (id, "applicationId", "operationId", kind, "eventVersion", state, "idempotencyKey", "createdAt", "updatedAt")
    VALUES
    (delivery_id, p_application_id, p_operation_id, 'RESULT', app_version, 'PENDING', idempotency_key, n, n);

  RETURN QUERY SELECT 'OK'::TEXT, target_status::TEXT, app_version, delivery_id;
END
$fn$;

-- 5. Revoke public/API execution and assign ownership to oak_registration_owner
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
DO $functions$
DECLARE f RECORD; api_role TEXT;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname IN ('oak_assessment_schedule_trial', 'oak_assessment_decide') LOOP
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
