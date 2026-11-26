BEGIN;
ALTER TABLE public.registration_applications ADD COLUMN "currentUserId" uuid REFERENCES public.users(id) ON DELETE RESTRICT;
ALTER TABLE public.registration_applications ADD COLUMN "pendingPasswordHash" text;
ALTER TABLE public.registration_applications ADD COLUMN "registeredEmail" text;
UPDATE public.registration_applications a SET "currentUserId"=a."userId","registeredEmail"=u.email FROM public.users u WHERE u.id=a."userId";
ALTER TABLE public.registration_applications ALTER COLUMN "registeredEmail" SET NOT NULL;
CREATE UNIQUE INDEX registration_applications_current_user_key ON public.registration_applications("currentUserId");
ALTER TABLE public.registration_applications ADD CONSTRAINT registration_current_owner
  CHECK ("currentUserId" IS NULL OR "currentUserId"="userId");
ALTER TABLE public.registration_applications ADD CONSTRAINT registration_pending_password
  CHECK ("pendingPasswordHash" IS NULL OR ("pendingPasswordHash" ~ '^[$]argon2id[$]' AND length("pendingPasswordHash")<=255));
DROP INDEX public."registration_applications_userId_key";
CREATE INDEX registration_applications_user_history ON public.registration_applications("userId","createdAt",id);

GRANT CREATE ON SCHEMA public TO oak_registration_owner;
CREATE FUNCTION public.oak_registration_initialize_current() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  NEW."currentUserId":=NEW."userId";
  SELECT email INTO NEW."registeredEmail" FROM public.users WHERE id=NEW."userId";
  RETURN NEW;
END;
$fn$;
ALTER FUNCTION public.oak_registration_initialize_current() OWNER TO oak_registration_owner;
REVOKE ALL ON FUNCTION public.oak_registration_initialize_current() FROM PUBLIC;
CREATE TRIGGER registration_initialize_current BEFORE INSERT ON public.registration_applications
  FOR EACH ROW EXECUTE FUNCTION public.oak_registration_initialize_current();

CREATE FUNCTION public.oak_registration_start_context(p_email text)
RETURNS TABLE("credentialHash" text, reapply boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT coalesce(a."pendingPasswordHash",u."passwordHash"),
    u.role='STUDENT' AND u.status='PENDING_APPROVAL' AND a.stage='SUBMITTED' AND a.status='REJECTED'
  FROM public.users u LEFT JOIN public.registration_applications a ON a."currentUserId"=u.id
  WHERE u.email=p_email;
$fn$;
ALTER FUNCTION public.oak_registration_start_context(text) OWNER TO oak_registration_owner;
REVOKE ALL ON FUNCTION public.oak_registration_start_context(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_registration_start_context(text) TO oak_runtime;

CREATE OR REPLACE FUNCTION public.oak_registration_start_match(p_email text,p_operation uuid)
RETURNS TABLE("applicationId" uuid,"userId" uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT a.id,a."userId" FROM public.registration_applications a JOIN public.users u ON u.id=a."currentUserId"
  WHERE u.email=p_email AND a."startOperationId"=p_operation AND a.stage='DRAFT' AND a.status='NEW';
$fn$;
CREATE OR REPLACE FUNCTION public.oak_registration_recovery_match(p_email text,p_expected text)
RETURNS TABLE("applicationId" uuid,"userId" uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT a.id,a."userId" FROM public.registration_applications a JOIN public.users u ON u.id=a."currentUserId"
  WHERE u.email=p_email AND coalesce(a."pendingPasswordHash",u."passwordHash")=p_expected
    AND u.role='STUDENT' AND u.status='PENDING_APPROVAL' AND a.stage='DRAFT' AND a.status='NEW';
$fn$;
CREATE OR REPLACE FUNCTION public.oak_registration_start(p_email TEXT,p_password TEXT,p_type TEXT,p_operation UUID,
 p_user UUID,p_app UUID,p_cap TEXT,p_challenge UUID,p_digest TEXT,p_retry BOOLEAN,p_expected TEXT,p_audit TEXT)
RETURNS TABLE(outcome TEXT,"challengeId" UUID,"codeExpiresAt" TIMESTAMPTZ(3),
 "resendAfter" TIMESTAMPTZ(3),"registrationExpiresAt" TIMESTAMPTZ(3),"deliveryId" UUID,issued BOOLEAN,"retryAfter" INTEGER)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $fn$
DECLARE u public.users%ROWTYPE; a public.registration_applications%ROWTYPE; fresh BOOLEAN:=false; restart BOOLEAN:=false;
BEGIN
 IF p_email IS NULL OR p_email<>lower(btrim(p_email)) OR char_length(p_email) NOT BETWEEN 3 AND 254
   OR p_password IS NULL OR p_password !~ '^\$argon2id\$' OR char_length(p_password)>255
   OR p_type IS NULL OR p_type NOT IN ('NEW_WHITE_BELT','EXPERIENCED') OR p_operation IS NULL THEN
   RAISE EXCEPTION 'Invalid registration operation' USING ERRCODE='22023';
 END IF;
 -- Same lock order for every start, independent of which email won a race.
 PERFORM pg_advisory_xact_lock(hashtextextended('registration-operation/'||p_operation::TEXT,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('registration-email/'||p_email,0));
 SELECT usr.id,usr.email,usr."passwordHash",usr.role,usr.status INTO u.id,u.email,u."passwordHash",u.role,u.status FROM public.users usr WHERE usr.email=p_email;
 IF u.id IS NULL THEN
   IF EXISTS(SELECT 1 FROM public.registration_applications WHERE "startOperationId"=p_operation) THEN RETURN; END IF;
   INSERT INTO public.users(id,email,"passwordHash",role,status,"createdAt","updatedAt")
     VALUES(p_user,p_email,p_password,'STUDENT','PENDING_APPROVAL',CURRENT_TIMESTAMP AT TIME ZONE 'UTC',CURRENT_TIMESTAMP AT TIME ZONE 'UTC');
   INSERT INTO public.registration_applications(id,"userId","studentType","startOperationId","updatedAt")
     VALUES(p_app,p_user,p_type::public."RegistrationStudentType",p_operation,clock_timestamp());
   SELECT * INTO a FROM public.registration_applications WHERE id=p_app FOR UPDATE;
   fresh:=true;
 ELSE
   SELECT * INTO a FROM public.registration_applications WHERE "currentUserId"=u.id FOR UPDATE;
   SELECT usr.id,usr.email,usr."passwordHash",usr.role,usr.status INTO u.id,u.email,u."passwordHash",u.role,u.status FROM public.users usr WHERE usr.id=u.id FOR UPDATE;
   IF u.role='STUDENT' AND u.status='PENDING_APPROVAL' AND a.stage='SUBMITTED' AND a.status='REJECTED'
     AND p_user=u.id AND NOT EXISTS(SELECT 1 FROM public.registration_applications WHERE "startOperationId"=p_operation) THEN
     UPDATE public.registration_applications SET "currentUserId"=NULL WHERE id=a.id;
     UPDATE public.registration_capabilities SET "revokedAt"=coalesce("revokedAt",clock_timestamp()) WHERE "applicationId"=a.id;
     INSERT INTO public.registration_applications(id,"userId","studentType","startOperationId","pendingPasswordHash","updatedAt")
       VALUES(p_app,u.id,p_type::public."RegistrationStudentType",p_operation,p_password,clock_timestamp());
     SELECT * INTO a FROM public.registration_applications WHERE id=p_app FOR UPDATE;
     fresh:=true;
   ELSE
   IF p_retry IS DISTINCT FROM true OR p_expected IS DISTINCT FROM coalesce(a."pendingPasswordHash",u."passwordHash")
     OR u.role<>'STUDENT' OR u.status<>'PENDING_APPROVAL' OR a.id IS NULL
     OR a."studentType"::TEXT<>p_type OR a.stage<>'DRAFT' OR a.status<>'NEW'
     OR a.id IS DISTINCT FROM p_app OR u.id IS DISTINCT FROM p_user THEN RETURN; END IF;
   IF coalesce(a."verificationWindowStartedAt",a."createdAt")+INTERVAL '1 hour' <= clock_timestamp() THEN
     -- Preserve the application identity, password hash and audit history.
     UPDATE public.registration_applications SET "verificationWindowStartedAt"=clock_timestamp()
       WHERE id=a.id;
     restart:=true;
   ELSIF a."startOperationId"<>p_operation THEN
     restart:=NOT EXISTS(SELECT FROM public.email_verification_challenges v
       WHERE v."applicationId"=a.id AND v."issueOperationId"=p_operation);
   END IF;
   END IF;
 END IF;
 RETURN QUERY SELECT * FROM public.oak_registration_issue(a.id,p_cap,p_challenge,p_digest,p_operation,restart,p_audit);
 IF fresh THEN PERFORM public.oak_registration_append_audit('REGISTRATION_STARTED',p_audit); END IF;
END
$fn$;
CREATE OR REPLACE FUNCTION public.oak_registration_verify(p_challenge UUID,p_digest TEXT,p_new_cap TEXT,p_audit TEXT)
RETURNS TABLE(outcome TEXT,"registrationExpiresAt" TIMESTAMPTZ(3))
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $fn$
DECLARE app_id UUID; a public.registration_applications%ROWTYPE; u public.users%ROWTYPE;
 v public.email_verification_challenges%ROWTYPE; n TIMESTAMPTZ(3); deadline TIMESTAMPTZ(3);
BEGIN
 app_id:=public.oak_current_registration_id(false);
 SELECT * INTO a FROM public.registration_applications WHERE id=app_id FOR UPDATE;
 SELECT usr.id,usr.email INTO u.id,u.email FROM public.users usr WHERE usr.id=a."userId" FOR UPDATE;
 SELECT * INTO v FROM public.email_verification_challenges WHERE "applicationId"=app_id FOR UPDATE;
 n:=clock_timestamp(); deadline:=coalesce(a."verificationWindowStartedAt",a."createdAt")+INTERVAL '1 hour';
 IF app_id IS NULL OR public.oak_current_registration_id(false) IS DISTINCT FROM app_id OR deadline<=n THEN
   RAISE EXCEPTION 'Registration authorization required' USING ERRCODE='28000'; END IF;
 IF a.stage<>'DRAFT' OR a.status<>'NEW' OR v."consumedAt" IS NOT NULL THEN RETURN QUERY SELECT 'INVALID',deadline; RETURN; END IF;
 IF v.attempts>=5 THEN RETURN QUERY SELECT 'LIMITED',deadline; RETURN; END IF;
 IF v."expiresAt"<=n THEN RETURN QUERY SELECT 'EXPIRED',deadline; RETURN; END IF;
 IF p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' OR p_new_cap IS NULL OR p_new_cap !~ '^[0-9a-f]{64}$' THEN
   RAISE EXCEPTION 'Invalid registration operation' USING ERRCODE='22023'; END IF;
 -- A keyed 256-bit digest comparison discloses no incremental information about the
 -- six-digit code; the HMAC key never enters SQL. Codes are account/app/challenge bound.
 IF p_challenge IS DISTINCT FROM v.id OR p_digest<>v."codeDigest" THEN
   UPDATE public.email_verification_challenges SET attempts=attempts+1 WHERE "applicationId"=app_id;
   PERFORM public.oak_registration_append_audit('EMAIL_VERIFICATION_FAILED',p_audit);
   RETURN QUERY SELECT CASE WHEN v.attempts+1>=5 THEN 'LIMITED' ELSE 'INVALID' END,deadline; RETURN;
 END IF;
 UPDATE public.email_verification_challenges SET "consumedAt"=n WHERE "applicationId"=app_id;
 UPDATE public.users SET "passwordHash"=coalesce(a."pendingPasswordHash","passwordHash"),"emailVerifiedAt"=coalesce("emailVerifiedAt",n AT TIME ZONE 'UTC'),"updatedAt"=n AT TIME ZONE 'UTC' WHERE id=u.id;
 UPDATE public.registration_applications SET "pendingPasswordHash"=NULL WHERE id=app_id;
 UPDATE public.registration_capabilities SET "revokedAt"=coalesce("revokedAt",n) WHERE "applicationId"=app_id;
 INSERT INTO public.registration_capabilities(id,"applicationId","tokenHash","challengeVersion","verifiedAt","expiresAt","createdAt")
   VALUES(gen_random_uuid(),app_id,p_new_cap,v.version,n,deadline,n);
 PERFORM set_config('oak.registration_hash',p_new_cap,true);
 PERFORM public.oak_registration_append_audit('EMAIL_VERIFIED',p_audit);
 RETURN QUERY SELECT 'OK',deadline;
END
$fn$;
CREATE OR REPLACE FUNCTION public.oak_registration_account(p_application_id uuid)
RETURNS TABLE(id uuid,email text,"displayName" text,"emailVerifiedAt" timestamp(3))
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT u.id,a."registeredEmail",u."displayName",u."emailVerifiedAt"
  FROM public.registration_applications a JOIN public.users u ON u.id=a."userId"
  WHERE a.id=p_application_id AND a.stage='SUBMITTED' AND public.oak_registration_is_admin();
$fn$;

-- A prior rejection must not override the latest application's pending status.
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
CREATE OR REPLACE FUNCTION public.oak_login_trial_rejected(p_student uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
  SELECT EXISTS(SELECT 1 FROM public.registration_applications a JOIN public.users u ON u.id=a."currentUserId"
    WHERE a."currentUserId"=p_student AND a.stage='SUBMITTED' AND a.status='REJECTED'
      AND a."rejectedAt" IS NOT NULL AND u.role='STUDENT' AND u.status='PENDING_APPROVAL');
$fn$;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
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
    d."idempotencyKey"::TEXT,
    a."registeredEmail"::TEXT AS "recipientEmail",
    COALESCE(u."displayName", 'Applicant')::TEXT AS "applicantName",
    t."startsAt",
    t."endsAt",
    COALESCE(t.timezone, 'Asia/Manila')::TEXT AS timezone,
    a.status::TEXT AS "decisionStatus"
  FROM public.email_deliveries d
  JOIN public.registration_applications a ON a.id = d."applicationId"
  JOIN public.users u ON u.id = a."userId"
  LEFT JOIN public.trial_assessments t ON t."applicationId" = a.id
  WHERE d.id = p_delivery_id
    AND d.kind IN ('TRIAL', 'RESULT');
END
$fn$;
CREATE OR REPLACE FUNCTION public.oak_enrollment_student(p_first BOOLEAN DEFAULT true) RETURNS public.registration_applications
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID := public.oak_current_user_id(); app public.registration_applications;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.enrollment:'||actor::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN
  RAISE EXCEPTION 'Session required' USING ERRCODE='28000';
 END IF;
 SELECT * INTO app FROM public.registration_applications WHERE "currentUserId"=actor FOR SHARE;
 IF app.id IS NULL OR app.stage<>'SUBMITTED' OR app.status NOT IN('APPROVED','ENROLLED')
  OR (p_first AND (app.status<>'APPROVED' OR EXISTS(SELECT 1 FROM public.student_enrollments WHERE "userId"=actor))) THEN
  RAISE EXCEPTION 'First enrollment unavailable' USING ERRCODE='P0001';
 END IF;
 RETURN app;
END $fn$;
COMMIT;
