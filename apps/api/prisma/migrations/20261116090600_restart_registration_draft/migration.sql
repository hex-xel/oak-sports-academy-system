BEGIN;
ALTER TABLE public.registration_applications ADD COLUMN "verificationWindowStartedAt" timestamptz(3);
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;

-- Only the API can call this after verifying the stored Argon2id hash.
CREATE FUNCTION public.oak_registration_recovery_match(p_email text,p_expected text)
RETURNS TABLE ("applicationId" uuid,"userId" uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT a.id,a."userId" FROM public.registration_applications a
 JOIN public.users u ON u.id=a."userId"
 WHERE u.email=p_email AND u."passwordHash"=p_expected
   AND u.role='STUDENT' AND u.status='PENDING_APPROVAL'
   AND a.stage='DRAFT' AND a.status='NEW'
$fn$;
REVOKE ALL ON FUNCTION public.oak_registration_recovery_match(text,text) FROM PUBLIC;
DO $acl$
DECLARE platform_role text;
BEGIN
 FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_registration_recovery_match(text,text) FROM %I', platform_role);
 END LOOP;
END
$acl$;
GRANT EXECUTE ON FUNCTION public.oak_registration_recovery_match(text,text) TO oak_runtime;
CREATE OR REPLACE FUNCTION public.oak_registration_issue(p_app UUID,p_cap TEXT,p_challenge UUID,
 p_digest TEXT,p_operation UUID,p_fresh BOOLEAN,p_audit TEXT)
RETURNS TABLE(outcome TEXT,"challengeId" UUID,"codeExpiresAt" TIMESTAMPTZ(3),
 "resendAfter" TIMESTAMPTZ(3),"registrationExpiresAt" TIMESTAMPTZ(3),"deliveryId" UUID,issued BOOLEAN,"retryAfter" INTEGER)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $fn$
DECLARE a public.registration_applications%ROWTYPE; v public.email_verification_challenges%ROWTYPE;
 n TIMESTAMPTZ(3):=clock_timestamp(); deadline TIMESTAMPTZ(3); delivery UUID;
 next_version INTEGER; preserve BOOLEAN; retry INTEGER;
BEGIN
 IF p_cap IS NULL OR p_cap !~ '^[0-9a-f]{64}$' OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$'
   OR p_challenge IS NULL OR p_operation IS NULL OR p_fresh IS NULL THEN
   RAISE EXCEPTION 'Invalid registration operation' USING ERRCODE='22023';
 END IF;
 SELECT * INTO a FROM public.registration_applications WHERE id=p_app FOR UPDATE;
 IF NOT FOUND OR a.stage<>'DRAFT' OR a.status<>'NEW' THEN
   RAISE EXCEPTION 'Registration authorization required' USING ERRCODE='28000';
 END IF;
 deadline:=coalesce(a."verificationWindowStartedAt",a."createdAt")+INTERVAL '1 hour';
 IF deadline<=n THEN
   RETURN QUERY SELECT 'EXPIRED',NULL::UUID,NULL::TIMESTAMPTZ,NULL::TIMESTAMPTZ,deadline,NULL::UUID,false,0; RETURN;
 END IF;
 SELECT * INTO v FROM public.email_verification_challenges WHERE "applicationId"=p_app FOR UPDATE;
 preserve:=v.id IS NOT NULL AND NOT p_fresh AND v."consumedAt" IS NULL AND v."expiresAt">n AND v.attempts<5
   AND NOT EXISTS (SELECT FROM public.email_deliveries d
     WHERE d."applicationId"=p_app AND d.kind='OTP' AND d."eventVersion"=v.version AND d.state='FAILED');
 IF NOT preserve THEN
   IF v.id IS NOT NULL AND v."resendAfter">n THEN
     retry:=greatest(1,ceil(extract(epoch FROM v."resendAfter"-n))::INTEGER);
     RETURN QUERY SELECT 'LIMITED',NULL::UUID,NULL::TIMESTAMPTZ,NULL::TIMESTAMPTZ,deadline,NULL::UUID,false,retry; RETURN;
   END IF;
   SELECT greatest(1,ceil(extract(epoch FROM min(d."createdAt")+INTERVAL '15 minutes'-n))::INTEGER)
     INTO retry FROM public.email_deliveries d WHERE d."applicationId"=p_app AND d.kind='OTP'
       AND d."createdAt">n-INTERVAL '15 minutes' HAVING count(*)>=5;
   IF retry IS NOT NULL THEN
     RETURN QUERY SELECT 'LIMITED',NULL::UUID,NULL::TIMESTAMPTZ,NULL::TIMESTAMPTZ,deadline,NULL::UUID,false,retry; RETURN;
   END IF;
   next_version:=coalesce(v.version,0)+1;
   IF v.id IS NULL THEN
     INSERT INTO public.email_verification_challenges(id,"applicationId","codeDigest",version,attempts,
       "expiresAt","resendAfter","issueOperationId","issuedAt")
       VALUES(p_challenge,p_app,p_digest,next_version,0,n+INTERVAL '10 minutes',n+INTERVAL '60 seconds',p_operation,n);
   ELSE
     UPDATE public.email_verification_challenges SET id=p_challenge,"codeDigest"=p_digest,version=next_version,
       attempts=0,"consumedAt"=NULL,"expiresAt"=n+INTERVAL '10 minutes',"resendAfter"=n+INTERVAL '60 seconds',
       "issueOperationId"=p_operation,"issuedAt"=n WHERE "applicationId"=p_app;
   END IF;
   delivery:=gen_random_uuid();
   INSERT INTO public.email_deliveries(id,"applicationId","operationId",kind,"eventVersion",state,
     "idempotencyKey","attemptCount","createdAt","updatedAt")
     VALUES(delivery,p_app,gen_random_uuid(),'OTP',next_version,'PENDING',
       'registration-otp/'||p_challenge::TEXT,0,n,n);
   SELECT * INTO v FROM public.email_verification_challenges WHERE "applicationId"=p_app;
 END IF;
 UPDATE public.registration_capabilities SET "revokedAt"=coalesce("revokedAt",n) WHERE "applicationId"=p_app;
 INSERT INTO public.registration_capabilities(id,"applicationId","tokenHash","challengeVersion","expiresAt","createdAt")
   VALUES(gen_random_uuid(),p_app,p_cap,v.version,deadline,n);
 PERFORM set_config('oak.session_hash','',true);
 PERFORM set_config('oak.registration_hash',p_cap,true);
 IF NOT preserve THEN PERFORM public.oak_registration_append_audit('EMAIL_VERIFICATION_REQUESTED',p_audit); END IF;
 RETURN QUERY SELECT 'OK',v.id,v."expiresAt",v."resendAfter",deadline,delivery,NOT preserve,0;
END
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
   SELECT * INTO a FROM public.registration_applications WHERE "userId"=u.id FOR UPDATE;
   SELECT usr.id,usr.email,usr."passwordHash",usr.role,usr.status INTO u.id,u.email,u."passwordHash",u.role,u.status FROM public.users usr WHERE usr.id=u.id FOR UPDATE;
   IF p_retry IS DISTINCT FROM true OR p_expected IS DISTINCT FROM u."passwordHash"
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
 UPDATE public.users SET "emailVerifiedAt"=coalesce("emailVerifiedAt",n AT TIME ZONE 'UTC'),"updatedAt"=n AT TIME ZONE 'UTC' WHERE id=u.id;
 UPDATE public.registration_capabilities SET "revokedAt"=coalesce("revokedAt",n) WHERE "applicationId"=app_id;
 INSERT INTO public.registration_capabilities(id,"applicationId","tokenHash","challengeVersion","verifiedAt","expiresAt","createdAt")
   VALUES(gen_random_uuid(),app_id,p_new_cap,v.version,n,deadline,n);
 PERFORM set_config('oak.registration_hash',p_new_cap,true);
 PERFORM public.oak_registration_append_audit('EMAIL_VERIFIED',p_audit);
 RETURN QUERY SELECT 'OK',deadline;
END
$fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
