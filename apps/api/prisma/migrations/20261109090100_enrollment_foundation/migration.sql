-- Feature 004 foundation only. No offers seeded, payment accepted or account changed.
-- Mutation entry points are authored in their later business tasks; runtime remains read-only.
BEGIN;
CREATE TYPE public."EnrollmentPaymentStatus" AS ENUM ('PENDING','CONFIRMED','REJECTED');
CREATE TYPE public."EnrollmentPaymentMethod" AS ENUM ('GCASH','QR_PH');
ALTER TABLE public.registration_applications ADD CONSTRAINT registration_applications_id_user_key UNIQUE(id,"userId");

CREATE TABLE public.training_offers (
 id UUID PRIMARY KEY, code VARCHAR(64) NOT NULL UNIQUE, "studentType" public."RegistrationStudentType" NOT NULL,
 "amountDueCentavos" INTEGER NOT NULL CHECK("amountDueCentavos">0), "includesUniform" BOOLEAN NOT NULL,
 "paidSessions" INTEGER NOT NULL DEFAULT 8 CHECK("paidSessions"=8),
 "bonusSessions" INTEGER NOT NULL DEFAULT 2 CHECK("bonusSessions"=2),
 "classMinutes" INTEGER NOT NULL DEFAULT 90 CHECK("classMinutes"=90),
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>0), enabled BOOLEAN NOT NULL DEFAULT true,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(), "updatedAt" TIMESTAMPTZ(3) NOT NULL,
 CONSTRAINT offer_first_group CHECK (
  (code='MODULE_1_GROUP' AND "studentType"='NEW_WHITE_BELT' AND "includesUniform") OR
  (code='EXPERIENCED_GROUP_UNIFORM' AND "studentType"='EXPERIENCED' AND "includesUniform") OR
  (code='EXPERIENCED_GROUP_NO_UNIFORM' AND "studentType"='EXPERIENCED' AND NOT "includesUniform"))
);
CREATE TABLE public.enrollment_checkouts (
 id UUID PRIMARY KEY, "userId" UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 "applicationId" UUID NOT NULL, "offerId" UUID NOT NULL REFERENCES public.training_offers(id) ON DELETE RESTRICT,
 "offerVersion" INTEGER NOT NULL CHECK("offerVersion">0), "offerCode" VARCHAR(64) NOT NULL,
 "studentType" public."RegistrationStudentType" NOT NULL,
 "amountDueCentavos" INTEGER NOT NULL CHECK("amountDueCentavos">0), "includesUniform" BOOLEAN NOT NULL,
 "paidSessions" INTEGER NOT NULL CHECK("paidSessions"=8), "bonusSessions" INTEGER NOT NULL CHECK("bonusSessions"=2),
 "classMinutes" INTEGER NOT NULL CHECK("classMinutes"=90), frequency INTEGER NOT NULL CHECK(frequency IN(2,3)),
 availability VARCHAR(8) NOT NULL CHECK(availability IN('weekday','weekend')), program VARCHAR(8),
 "destinationSnapshot" JSONB NOT NULL,
 "operationId" UUID NOT NULL UNIQUE, "payloadHash" CHAR(64) NOT NULL CHECK("payloadHash"~'^[0-9a-f]{64}$'),
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 FOREIGN KEY("applicationId","userId") REFERENCES public.registration_applications(id,"userId") ON DELETE RESTRICT,
 UNIQUE(id,"userId","amountDueCentavos"),
 CONSTRAINT checkout_program CHECK (
  ("studentType"='NEW_WHITE_BELT' AND program IS NULL) OR
  ("studentType"='EXPERIENCED' AND program IS NOT NULL AND program IN('kyorugi','poomsae','mixed'))),
 CONSTRAINT checkout_destination CHECK (coalesce(
  jsonb_typeof("destinationSnapshot")='object' AND
  ("destinationSnapshot"->>'mode') IS NOT NULL AND ("destinationSnapshot"->>'mode') IN('synthetic','live') AND
  jsonb_typeof("destinationSnapshot"->'gcash')='object' AND
  jsonb_typeof("destinationSnapshot"->'qrPh')='object' AND
  jsonb_typeof("destinationSnapshot"->'gcash'->'payeeName')='string' AND
  jsonb_typeof("destinationSnapshot"->'qrPh'->'payeeName')='string' AND
  jsonb_typeof("destinationSnapshot"->'gcash'->'assetVersion')='string' AND
  jsonb_typeof("destinationSnapshot"->'qrPh'->'assetVersion')='string' AND
  char_length("destinationSnapshot"->'gcash'->>'payeeName') BETWEEN 1 AND 200 AND
  char_length("destinationSnapshot"->'qrPh'->>'payeeName') BETWEEN 1 AND 200 AND
  ("destinationSnapshot"->'gcash'->>'assetVersion')~'^[0-9a-f]{64}$' AND
  ("destinationSnapshot"->'qrPh'->>'assetVersion')~'^[0-9a-f]{64}$',false))
);
CREATE INDEX enrollment_checkouts_user_created_idx ON public.enrollment_checkouts("userId","createdAt",id);
CREATE TABLE public.enrollment_payments (
 id UUID PRIMARY KEY, "userId" UUID NOT NULL, "checkoutId" UUID NOT NULL,
 "amountSentCentavos" INTEGER NOT NULL CHECK("amountSentCentavos">0), method public."EnrollmentPaymentMethod" NOT NULL,
 reference VARCHAR(100) NOT NULL, "canonicalReference" VARCHAR(100) NOT NULL UNIQUE,
 status public."EnrollmentPaymentStatus" NOT NULL DEFAULT 'PENDING', version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
 "operationId" UUID NOT NULL UNIQUE, "payloadHash" CHAR(64) NOT NULL CHECK("payloadHash"~'^[0-9a-f]{64}$'),
 "decisionOperationId" UUID UNIQUE, "decisionHash" CHAR(64), "decidedBy" UUID REFERENCES public.users(id) ON DELETE RESTRICT,
 "decidedAt" TIMESTAMPTZ(3), reason VARCHAR(300), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 UNIQUE(id,"userId"),
 FOREIGN KEY("checkoutId","userId","amountSentCentavos")
  REFERENCES public.enrollment_checkouts(id,"userId","amountDueCentavos") ON DELETE RESTRICT,
 CONSTRAINT payment_reference CHECK (char_length(reference) BETWEEN 1 AND 100 AND reference=btrim(reference)
   AND reference COLLATE "C" ~ '^[ -~]+$' AND "canonicalReference"=upper(reference COLLATE "C")),
 CONSTRAINT payment_decision CHECK (
  (status='PENDING' AND version=1 AND "decisionOperationId" IS NULL AND "decisionHash" IS NULL
   AND "decidedBy" IS NULL AND "decidedAt" IS NULL AND reason IS NULL) OR
  (status IN('CONFIRMED','REJECTED') AND version=2 AND "decisionOperationId" IS NOT NULL
   AND "decisionHash" IS NOT NULL AND "decisionHash"~'^[0-9a-f]{64}$' AND "decidedBy" IS NOT NULL AND "decidedAt" IS NOT NULL)),
 CONSTRAINT payment_reason CHECK(reason IS NULL OR (reason=btrim(reason) AND char_length(reason) BETWEEN 1 AND 300))
);
CREATE UNIQUE INDEX payment_one_pending_per_student ON public.enrollment_payments("userId") WHERE status='PENDING';
CREATE INDEX enrollment_payments_user_created_idx ON public.enrollment_payments("userId","createdAt",id);
CREATE INDEX enrollment_payments_status_created_idx ON public.enrollment_payments(status,"createdAt",id);
CREATE TABLE public.student_enrollments (
 id UUID PRIMARY KEY, "userId" UUID NOT NULL UNIQUE, "applicationId" UUID NOT NULL UNIQUE,
 "paymentId" UUID NOT NULL UNIQUE, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 FOREIGN KEY("applicationId","userId") REFERENCES public.registration_applications(id,"userId") ON DELETE RESTRICT,
 FOREIGN KEY("paymentId","userId") REFERENCES public.enrollment_payments(id,"userId") ON DELETE RESTRICT,
 UNIQUE(id,"userId"), UNIQUE("applicationId","userId"), UNIQUE("paymentId","userId")
);
CREATE TABLE public.package_entitlements (
 id UUID PRIMARY KEY, "enrollmentId" UUID NOT NULL UNIQUE, "userId" UUID NOT NULL,
 "startsAt" TIMESTAMPTZ(3) NOT NULL, "endsAt" TIMESTAMPTZ(3) NOT NULL,
 "totalSessions" INTEGER NOT NULL DEFAULT 10 CHECK("totalSessions"=10),
 "usedSessions" INTEGER NOT NULL DEFAULT 0 CHECK("usedSessions"=0),
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 FOREIGN KEY("enrollmentId","userId") REFERENCES public.student_enrollments(id,"userId") ON DELETE RESTRICT,
 UNIQUE("enrollmentId","userId"),
 CONSTRAINT package_calendar_month CHECK ("endsAt">"startsAt" AND "endsAt"=
  (("startsAt" AT TIME ZONE 'Asia/Manila')+INTERVAL '1 month') AT TIME ZONE 'Asia/Manila')
);
CREATE INDEX package_entitlements_user_start_idx ON public.package_entitlements("userId","startsAt",id);
CREATE TABLE public.payment_outcomes (
 id UUID PRIMARY KEY, "paymentId" UUID NOT NULL UNIQUE, "userId" UUID NOT NULL,
 status public."EnrollmentPaymentStatus" NOT NULL CHECK(status IN('CONFIRMED','REJECTED')),
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 FOREIGN KEY("paymentId","userId") REFERENCES public.enrollment_payments(id,"userId") ON DELETE RESTRICT,
 UNIQUE("paymentId","userId")
);
CREATE INDEX payment_outcomes_user_created_idx ON public.payment_outcomes("userId","createdAt",id);
CREATE TABLE public.payment_outcome_deliveries (
 id UUID PRIMARY KEY, "outcomeId" UUID NOT NULL UNIQUE REFERENCES public.payment_outcomes(id) ON DELETE RESTRICT,
 state public."RegistrationEmailState" NOT NULL DEFAULT 'PENDING', "idempotencyKey" VARCHAR(256) NOT NULL UNIQUE,
 "attemptCount" INTEGER NOT NULL DEFAULT 0 CHECK("attemptCount">=0), "providerId" VARCHAR(255),
 "reasonCode" VARCHAR(60), "acceptedAt" TIMESTAMPTZ(3), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT payment_delivery_receipt CHECK (
  (state='SENT' AND "providerId" IS NOT NULL AND "acceptedAt" IS NOT NULL AND "attemptCount">0) OR
  (state<>'SENT' AND "providerId" IS NULL AND "acceptedAt" IS NULL))
);

-- Structural guards apply even to privileged fixtures. They are not authorization
-- or replacement business workflows; no trigger performs activation or audit writes.
CREATE FUNCTION public.oak_guard_enrollment_records() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE offer public.training_offers%ROWTYPE; payment public.enrollment_payments%ROWTYPE;
 app public.registration_applications%ROWTYPE; checkout public.enrollment_checkouts%ROWTYPE;
BEGIN
 IF TG_OP='UPDATE' THEN
  IF TG_TABLE_NAME='enrollment_payments' THEN
   IF OLD.status<>'PENDING' OR NEW.status NOT IN('CONFIRMED','REJECTED') OR
    (to_jsonb(NEW)-ARRAY['status','version','decisionOperationId','decisionHash','decidedBy','decidedAt','reason'])
     IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','version','decisionOperationId','decisionHash','decidedBy','decidedAt','reason']) THEN
    RAISE EXCEPTION 'Immutable payment or terminal decision' USING ERRCODE='23514';
   END IF;
   IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=NEW."decidedBy" AND u.role='ADMIN'
    AND u.status='ACTIVE' AND u."emailVerifiedAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'Eligible decision actor required' USING ERRCODE='23514';
   END IF;
  ELSIF TG_TABLE_NAME='training_offers' THEN
   IF NEW.version<>OLD.version+1 OR
    (to_jsonb(NEW)-ARRAY['amountDueCentavos','version','enabled','updatedAt']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['amountDueCentavos','version','enabled','updatedAt']) THEN
    RAISE EXCEPTION 'Invalid offer revision' USING ERRCODE='23514';
   END IF;
  ELSE RAISE EXCEPTION 'Immutable enrollment snapshot' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
 END IF;
 IF TG_TABLE_NAME='enrollment_checkouts' THEN
  SELECT * INTO offer FROM public.training_offers WHERE id=NEW."offerId" FOR SHARE;
  SELECT * INTO app FROM public.registration_applications WHERE id=NEW."applicationId";
  IF offer.id IS NULL OR app.id IS NULL OR NOT offer.enabled OR app.status<>'APPROVED' OR app.stage<>'SUBMITTED'
   OR app."userId"<>NEW."userId" OR app."studentType"<>offer."studentType"
   OR ROW(NEW."offerVersion",NEW."offerCode",NEW."studentType",NEW."amountDueCentavos",NEW."includesUniform",NEW."paidSessions",NEW."bonusSessions",NEW."classMinutes")
    IS DISTINCT FROM ROW(offer.version,offer.code,offer."studentType",offer."amountDueCentavos",offer."includesUniform",offer."paidSessions",offer."bonusSessions",offer."classMinutes") THEN
   RAISE EXCEPTION 'Invalid checkout snapshot' USING ERRCODE='23514';
  END IF;
 ELSIF TG_TABLE_NAME='enrollment_payments' THEN
  IF NEW.status<>'PENDING' THEN RAISE EXCEPTION 'New payment must be pending' USING ERRCODE='23514'; END IF;
 ELSIF TG_TABLE_NAME='student_enrollments' THEN
  SELECT * INTO payment FROM public.enrollment_payments WHERE id=NEW."paymentId" FOR SHARE;
  SELECT * INTO checkout FROM public.enrollment_checkouts WHERE id=payment."checkoutId";
  IF payment.id IS NULL OR payment.status<>'CONFIRMED' OR checkout."applicationId" IS DISTINCT FROM NEW."applicationId" THEN
   RAISE EXCEPTION 'Confirmed matching payment required' USING ERRCODE='23514';
  END IF;
 ELSIF TG_TABLE_NAME='package_entitlements' THEN
  SELECT p.* INTO payment FROM public.student_enrollments e
   JOIN public.enrollment_payments p ON p.id=e."paymentId" WHERE e.id=NEW."enrollmentId";
  IF payment.id IS NULL OR payment.status<>'CONFIRMED' OR payment."decidedAt" IS DISTINCT FROM NEW."startsAt" THEN
   RAISE EXCEPTION 'Grant must start at payment confirmation' USING ERRCODE='23514';
  END IF;
 ELSIF TG_TABLE_NAME='payment_outcomes' THEN
  SELECT * INTO payment FROM public.enrollment_payments WHERE id=NEW."paymentId" FOR SHARE;
  IF payment.id IS NULL OR payment.status IS DISTINCT FROM NEW.status THEN
   RAISE EXCEPTION 'Matching terminal payment required' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_guard_enrollment_records() FROM PUBLIC;
DO $triggers$
DECLARE t TEXT;
BEGIN
 FOREACH t IN ARRAY ARRAY['training_offers','enrollment_checkouts','enrollment_payments','student_enrollments','package_entitlements','payment_outcomes'] LOOP
  EXECUTE format('CREATE TRIGGER enrollment_record_guard BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.oak_guard_enrollment_records()',t);
 END LOOP;
END $triggers$;

-- No new definer entry point is executable by runtime until its task supplies
-- the full authorization/locking/audit workflow. Keeping this phase closed is deliberate.
DO $role$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_enrollment_owner') THEN
  CREATE ROLE oak_enrollment_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
 END IF;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_enrollment_owner' AND
  (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
  OR EXISTS(SELECT 1 FROM pg_auth_members WHERE member='oak_enrollment_owner'::regrole)
  OR pg_has_role('oak_runtime','oak_enrollment_owner','MEMBER') THEN
  RAISE EXCEPTION 'Unsafe enrollment function owner';
 END IF;
END $role$;
GRANT USAGE ON SCHEMA public TO oak_enrollment_owner;
GRANT EXECUTE ON FUNCTION public.oak_current_user_id() TO oak_enrollment_owner;
GRANT SELECT(id,role,status,"emailVerifiedAt") ON public.users TO oak_enrollment_owner;
CREATE POLICY enrollment_owner_user_read ON public.users FOR SELECT TO oak_enrollment_owner USING(true);
GRANT SELECT ON public.registration_applications TO oak_enrollment_owner;
CREATE POLICY enrollment_owner_application_read ON public.registration_applications FOR SELECT TO oak_enrollment_owner USING(true);

DO $security$
DECLARE t TEXT; api_role TEXT;
BEGIN
 FOREACH t IN ARRAY ARRAY['training_offers','enrollment_checkouts','enrollment_payments','student_enrollments','package_entitlements','payment_outcomes','payment_outcome_deliveries'] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC,oak_runtime',t);
  FOREACH api_role IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=api_role) THEN
    EXECUTE format('REVOKE ALL ON public.%I FROM %I',t,api_role);
   END IF;
  END LOOP;
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON public.%I TO oak_enrollment_owner',t);
  EXECUTE format('CREATE POLICY enrollment_function_owner ON public.%I FOR ALL TO oak_enrollment_owner USING(true) WITH CHECK(true)',t);
  IF t<>'payment_outcome_deliveries' THEN EXECUTE format('GRANT SELECT ON public.%I TO oak_runtime',t); END IF;
 END LOOP;
END $security$;
CREATE POLICY enrollment_offer_read ON public.training_offers FOR SELECT TO oak_runtime USING(
 EXISTS(SELECT 1 FROM public.users WHERE id=(SELECT public.oak_current_user_id()) AND role IN('STUDENT','ADMIN')));
DO $reads$
DECLARE t TEXT;
BEGIN
 FOREACH t IN ARRAY ARRAY['enrollment_checkouts','enrollment_payments','student_enrollments','package_entitlements','payment_outcomes'] LOOP
  EXECUTE format('CREATE POLICY enrollment_owned_read ON public.%I FOR SELECT TO oak_runtime USING(
   "userId"=(SELECT public.oak_current_user_id()) AND EXISTS(SELECT 1 FROM public.users WHERE id=(SELECT public.oak_current_user_id()) AND role=''STUDENT''))',t);
  EXECUTE format('CREATE POLICY enrollment_admin_read ON public.%I FOR SELECT TO oak_runtime USING(public.oak_registration_is_admin())',t);
 END LOOP;
END $reads$;
COMMIT;
