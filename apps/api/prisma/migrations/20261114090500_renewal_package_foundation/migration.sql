-- Feature007 T005. Shared financial constraints and closed successor foundation.
-- No renewal endpoint, offer enablement, credit redemption or paid activation occurs here.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- Refuse ambiguous/incomplete old enrollment grants; do not invent paid history.
DO $legacy$ BEGIN
 IF EXISTS(SELECT 1 FROM public.student_enrollments e LEFT JOIN public.package_entitlements p ON p."enrollmentId"=e.id AND p."userId"=e."userId"
  JOIN public.enrollment_payments pay ON pay.id=e."paymentId" AND pay."userId"=e."userId"
  WHERE p.id IS NULL OR pay.status<>'CONFIRMED' OR p."startsAt" IS DISTINCT FROM pay."decidedAt" OR p."totalSessions"<>10) THEN
  RAISE EXCEPTION 'Ambiguous legacy enrollment grant; renewal migration refused';
 END IF;
END $legacy$;

ALTER TABLE public.training_offers ADD COLUMN purpose VARCHAR(7) NOT NULL DEFAULT 'FIRST',
 ADD CONSTRAINT training_offer_purpose_key UNIQUE(id,purpose);
ALTER TABLE public.training_offers DROP CONSTRAINT offer_first_group;
ALTER TABLE public.training_offers ADD CONSTRAINT offer_group_purpose CHECK(
 (purpose='FIRST' AND ((code='MODULE_1_GROUP' AND "studentType"='NEW_WHITE_BELT' AND "includesUniform") OR
  (code='EXPERIENCED_GROUP_UNIFORM' AND "studentType"='EXPERIENCED' AND "includesUniform") OR
  (code='EXPERIENCED_GROUP_NO_UNIFORM' AND "studentType"='EXPERIENCED' AND NOT "includesUniform"))) OR
 (purpose='RENEWAL' AND NOT "includesUniform" AND ((code IN('MODULE_1_GROUP_RENEWAL','MODULE_2_GROUP_RENEWAL') AND "studentType"='NEW_WHITE_BELT') OR
  (code='EXPERIENCED_GROUP_RENEWAL' AND "studentType"='EXPERIENCED'))));
ALTER TABLE public.enrollment_checkouts ADD COLUMN purpose VARCHAR(7) NOT NULL DEFAULT 'FIRST' CHECK(purpose IN('FIRST','RENEWAL')),
 ADD CONSTRAINT checkout_purpose_owner_key UNIQUE(id,"userId",purpose),
 ADD CONSTRAINT checkout_offer_purpose_source FOREIGN KEY("offerId",purpose) REFERENCES public.training_offers(id,purpose) ON DELETE RESTRICT;
ALTER TABLE public.enrollment_payments ADD COLUMN purpose VARCHAR(7) NOT NULL DEFAULT 'FIRST' CHECK(purpose IN('FIRST','RENEWAL')),
 ADD CONSTRAINT payment_purpose_owner_key UNIQUE(id,"userId",purpose),
 ADD CONSTRAINT payment_checkout_purpose_source FOREIGN KEY("checkoutId","userId",purpose) REFERENCES public.enrollment_checkouts(id,"userId",purpose) ON DELETE RESTRICT;
-- Keep the existing global canonicalReference UNIQUE and one-Pending partial index
-- byte-for-byte: no parallel reference registry and no per-purpose exception.

ALTER TABLE public.package_entitlements
 ADD COLUMN kind VARCHAR(7) NOT NULL DEFAULT 'FIRST',
 ADD COLUMN "cycleNumber" INTEGER NOT NULL DEFAULT 0,
 ADD COLUMN "baseSessions" INTEGER NOT NULL DEFAULT 10,
 ADD COLUMN "redeemedSessions" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.package_entitlements DROP CONSTRAINT "package_entitlements_enrollmentId_key";
ALTER TABLE public.package_entitlements DROP CONSTRAINT "package_entitlements_enrollmentId_userId_key";
ALTER TABLE public.package_entitlements DROP CONSTRAINT "package_entitlements_totalSessions_check";
ALTER TABLE public.package_entitlements ADD CONSTRAINT package_cycle_totals CHECK(
 "baseSessions"=10 AND "redeemedSessions">=0 AND "redeemedSessions"<=2147483637 AND
 "totalSessions"::bigint=10::bigint+"redeemedSessions"::bigint AND
 ((kind='FIRST' AND "cycleNumber"=0 AND "redeemedSessions"=0) OR (kind='RENEWAL' AND "cycleNumber">0 AND "cycleNumber"<2147483647))),
 ADD CONSTRAINT package_enrollment_cycle_key UNIQUE("enrollmentId","cycleNumber"),
 ADD CONSTRAINT package_cycle_owner_key UNIQUE(id,"enrollmentId","userId","cycleNumber");
CREATE UNIQUE INDEX package_one_first_per_enrollment ON public.package_entitlements("enrollmentId") WHERE kind='FIRST';

CREATE TABLE public.enrollment_current_package (
 "enrollmentId" UUID PRIMARY KEY,"userId" UUID NOT NULL UNIQUE,"entitlementId" UUID NOT NULL UNIQUE,
 "cycleNumber" INTEGER NOT NULL DEFAULT 0 CHECK("cycleNumber">=0 AND "cycleNumber"<2147483647),
 version INTEGER NOT NULL DEFAULT 1 CHECK(version::bigint="cycleNumber"::bigint+1),"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT current_package_enrollment_owner_key UNIQUE("enrollmentId","userId"),
 CONSTRAINT current_package_enrollment_source FOREIGN KEY("enrollmentId","userId") REFERENCES public.student_enrollments(id,"userId") ON DELETE RESTRICT,
 CONSTRAINT current_package_cycle_source FOREIGN KEY("entitlementId","enrollmentId","userId","cycleNumber") REFERENCES public.package_entitlements(id,"enrollmentId","userId","cycleNumber") ON DELETE RESTRICT
);
CREATE TABLE public.renewal_checkout_context (
 "checkoutId" UUID PRIMARY KEY,"userId" UUID NOT NULL,purpose VARCHAR(7) NOT NULL DEFAULT 'RENEWAL' CHECK(purpose='RENEWAL'),
 "enrollmentId" UUID NOT NULL,"predecessorId" UUID NOT NULL,"predecessorCycle" INTEGER NOT NULL CHECK("predecessorCycle">=0 AND "predecessorCycle"<2147483646),
 "currentPackageVersion" INTEGER NOT NULL CHECK("currentPackageVersion">0 AND "currentPackageVersion"::bigint="predecessorCycle"::bigint+1),
 "progressVersion" INTEGER NOT NULL CHECK("progressVersion">0),module INTEGER CHECK(module IN(1,2)),
 "operationId" UUID NOT NULL UNIQUE,"requestHash" CHAR(64) NOT NULL CHECK("requestHash"~'^[0-9a-f]{64}$'),
 "estimatedMedicalCredits" INTEGER NOT NULL DEFAULT 0 CHECK("estimatedMedicalCredits">=0),"retrievedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT renewal_context_checkout_source FOREIGN KEY("checkoutId","userId",purpose) REFERENCES public.enrollment_checkouts(id,"userId",purpose) ON DELETE RESTRICT,
 CONSTRAINT renewal_context_enrollment_source FOREIGN KEY("enrollmentId","userId") REFERENCES public.student_enrollments(id,"userId") ON DELETE RESTRICT,
 CONSTRAINT renewal_context_predecessor_source FOREIGN KEY("predecessorId","enrollmentId","userId","predecessorCycle") REFERENCES public.package_entitlements(id,"enrollmentId","userId","cycleNumber") ON DELETE RESTRICT,
 CONSTRAINT renewal_context_checkout_owner_key UNIQUE("checkoutId","userId",purpose),
 CONSTRAINT renewal_context_identity_key UNIQUE("checkoutId","userId")
);
CREATE INDEX renewal_context_enrollment_idx ON public.renewal_checkout_context("enrollmentId","userId","retrievedAt");
CREATE INDEX renewal_context_predecessor_idx ON public.renewal_checkout_context("predecessorId");
CREATE TABLE public.renewal_activations (
 id UUID PRIMARY KEY,"paymentId" UUID NOT NULL UNIQUE,"checkoutId" UUID NOT NULL UNIQUE,"userId" UUID NOT NULL,
 purpose VARCHAR(7) NOT NULL DEFAULT 'RENEWAL' CHECK(purpose='RENEWAL'),"enrollmentId" UUID NOT NULL,
 "predecessorId" UUID NOT NULL UNIQUE,"successorId" UUID NOT NULL UNIQUE,"predecessorCycle" INTEGER NOT NULL CHECK("predecessorCycle">=0 AND "predecessorCycle"<2147483646),
 "cycleNumber" INTEGER NOT NULL CHECK("cycleNumber"::bigint="predecessorCycle"::bigint+1),module INTEGER CHECK(module IN(1,2)),
 "progressVersion" INTEGER NOT NULL CHECK("progressVersion">0),"redeemedSessions" INTEGER NOT NULL DEFAULT 0 CHECK("redeemedSessions">=0 AND "redeemedSessions"<=2147483637),
 -- T006 replaces this closed accounting gate with actual single-use redemption checks.
 CONSTRAINT renewal_credit_redemption_closed CHECK("redeemedSessions"=0),
 "redemptionBatchId" UUID NOT NULL UNIQUE,"operationId" UUID NOT NULL UNIQUE,"actorId" UUID NOT NULL,
 "requestHash" CHAR(64) NOT NULL CHECK("requestHash"~'^[0-9a-f]{64}$'),
 receipt JSONB NOT NULL CHECK(jsonb_typeof(receipt)='object' AND octet_length(receipt::text)<=32768),"confirmedAt" TIMESTAMPTZ(3) NOT NULL,
 CONSTRAINT renewal_activation_payment_source FOREIGN KEY("paymentId","userId",purpose) REFERENCES public.enrollment_payments(id,"userId",purpose) ON DELETE RESTRICT,
 CONSTRAINT renewal_activation_context_source FOREIGN KEY("checkoutId","userId") REFERENCES public.renewal_checkout_context("checkoutId","userId") ON DELETE RESTRICT,
 CONSTRAINT renewal_activation_predecessor_source FOREIGN KEY("predecessorId","enrollmentId","userId","predecessorCycle") REFERENCES public.package_entitlements(id,"enrollmentId","userId","cycleNumber") ON DELETE RESTRICT,
 CONSTRAINT renewal_activation_successor_source FOREIGN KEY("successorId","enrollmentId","userId","cycleNumber") REFERENCES public.package_entitlements(id,"enrollmentId","userId","cycleNumber") ON DELETE RESTRICT,
 CONSTRAINT renewal_activation_payment_owner_key UNIQUE("paymentId","userId",purpose),
 CONSTRAINT renewal_activation_context_owner_key UNIQUE("checkoutId","userId")
);
CREATE INDEX renewal_activation_history_idx ON public.renewal_activations("enrollmentId","userId","confirmedAt",id);

DO $security$ DECLARE t TEXT; r TEXT; BEGIN
 FOREACH t IN ARRAY ARRAY['enrollment_current_package','renewal_checkout_context','renewal_activations'] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC,oak_runtime',t);
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON public.%I FROM %I',t,r); END IF;
  END LOOP;
  EXECUTE format('GRANT SELECT,INSERT ON public.%I TO oak_enrollment_owner',t);
  EXECUTE format('CREATE POLICY renewal_private_owner ON public.%I FOR ALL TO oak_enrollment_owner USING(true) WITH CHECK(true)',t);
 END LOOP;
END $security$;
GRANT UPDATE("entitlementId","cycleNumber",version,"updatedAt") ON public.enrollment_current_package TO oak_enrollment_owner;

CREATE FUNCTION public.oak_guard_renewal_history() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN RAISE EXCEPTION 'Immutable renewal history' USING ERRCODE='23514'; END $fn$;

CREATE FUNCTION public.oak_guard_current_package() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW."cycleNumber"<>0 OR NEW.version<>1 THEN RAISE EXCEPTION 'Current package must begin with first grant' USING ERRCODE='23514'; END IF;
 ELSIF NEW."enrollmentId"<>OLD."enrollmentId" OR NEW."userId"<>OLD."userId" OR
  NEW."cycleNumber"::bigint<>OLD."cycleNumber"::bigint+1 OR NEW.version::bigint<>OLD.version::bigint+1 OR NEW."entitlementId"=OLD."entitlementId" THEN
  RAISE EXCEPTION 'Invalid current package transition' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;

CREATE FUNCTION public.oak_guard_renewal_context() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE c public.enrollment_checkouts%ROWTYPE; ptr public.enrollment_current_package%ROWTYPE; selected INTEGER; progress BIGINT;
BEGIN
 SELECT * INTO c FROM public.enrollment_checkouts WHERE id=NEW."checkoutId";
 SELECT * INTO ptr FROM public.enrollment_current_package WHERE "enrollmentId"=NEW."enrollmentId" AND "userId"=NEW."userId";
 SELECT 1+count(*) INTO progress FROM public.module_progress_revisions WHERE "enrollmentId"=NEW."enrollmentId" AND "userId"=NEW."userId";
 selected:=CASE WHEN EXISTS(SELECT 1 FROM public.module_progress WHERE "enrollmentId"=NEW."enrollmentId" AND module=1 AND state='COMPLETED') THEN 2 ELSE 1 END;
 IF c.id IS NULL OR c.purpose<>'RENEWAL' OR c."userId"<>NEW."userId" OR c."operationId"<>NEW."operationId" OR c."payloadHash"<>NEW."requestHash" OR
  ptr."enrollmentId" IS NULL OR ptr."entitlementId"<>NEW."predecessorId" OR ptr."cycleNumber"<>NEW."predecessorCycle" OR ptr.version<>NEW."currentPackageVersion" OR
  NEW."progressVersion"::bigint<>progress OR
  (c."studentType"='NEW_WHITE_BELT' AND (NEW.module IS DISTINCT FROM selected OR c."offerCode"<>CASE selected WHEN 1 THEN 'MODULE_1_GROUP_RENEWAL' ELSE 'MODULE_2_GROUP_RENEWAL' END)) OR
  (c."studentType"='EXPERIENCED' AND (NEW.module IS NOT NULL OR c."offerCode"<>'EXPERIENCED_GROUP_RENEWAL')) THEN
  RAISE EXCEPTION 'Invalid renewal quote source' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;

CREATE FUNCTION public.oak_check_renewal_consistency() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE a public.renewal_activations%ROWTYPE; pay public.enrollment_payments%ROWTYPE;
 q public.renewal_checkout_context%ROWTYPE; successor public.package_entitlements%ROWTYPE; ptr public.enrollment_current_package%ROWTYPE;
BEGIN
 IF TG_TABLE_NAME='enrollment_checkouts' THEN
  IF NEW.purpose='RENEWAL' AND NOT EXISTS(SELECT 1 FROM public.renewal_checkout_context WHERE "checkoutId"=NEW.id) THEN
   RAISE EXCEPTION 'Renewal checkout missing immutable context' USING ERRCODE='23514'; END IF;
  RETURN NULL;
 ELSIF TG_TABLE_NAME='enrollment_payments' THEN
  IF NEW.purpose<>'RENEWAL' THEN RETURN NULL; END IF;
  SELECT * INTO pay FROM public.enrollment_payments WHERE id=NEW.id;
  IF NOT EXISTS(SELECT 1 FROM public.payment_receipts image WHERE image."paymentId"=pay.id AND image."checkoutId"=pay."checkoutId" AND image."userId"=pay."userId" AND image.state='READY' AND NOT image."cleanupPending") THEN
   RAISE EXCEPTION 'Renewal payment requires Ready receipt' USING ERRCODE='23514'; END IF;
  IF pay.status<>'CONFIRMED' THEN RETURN NULL; END IF;
  SELECT * INTO a FROM public.renewal_activations WHERE "paymentId"=pay.id;
 ELSIF TG_TABLE_NAME='package_entitlements' THEN
  IF NEW.kind<>'RENEWAL' THEN RETURN NULL; END IF;
  SELECT * INTO a FROM public.renewal_activations WHERE "successorId"=NEW.id;
 ELSIF TG_TABLE_NAME='enrollment_current_package' THEN
  IF NEW."cycleNumber"=0 THEN RETURN NULL; END IF;
  SELECT * INTO a FROM public.renewal_activations WHERE "successorId"=NEW."entitlementId";
 ELSE SELECT * INTO a FROM public.renewal_activations WHERE id=NEW.id;
 END IF;
 IF a.id IS NULL THEN RAISE EXCEPTION 'Renewal activation missing' USING ERRCODE='23514'; END IF;
 SELECT * INTO pay FROM public.enrollment_payments WHERE id=a."paymentId";
 SELECT * INTO q FROM public.renewal_checkout_context WHERE "checkoutId"=a."checkoutId";
 SELECT * INTO successor FROM public.package_entitlements WHERE id=a."successorId";
 SELECT * INTO ptr FROM public.enrollment_current_package WHERE "enrollmentId"=a."enrollmentId";
 IF pay.status<>'CONFIRMED' OR pay.purpose<>'RENEWAL' OR pay."checkoutId"<>a."checkoutId" OR pay."decidedAt" IS DISTINCT FROM a."confirmedAt" OR
  pay."decisionOperationId" IS DISTINCT FROM a."operationId" OR pay."decidedBy" IS DISTINCT FROM a."actorId" OR pay."decisionHash" IS DISTINCT FROM a."requestHash" OR
  q."enrollmentId"<>a."enrollmentId" OR q."predecessorId"<>a."predecessorId" OR q."predecessorCycle"<>a."predecessorCycle" OR
  q.module IS DISTINCT FROM a.module OR q."progressVersion"<>a."progressVersion" OR
  successor.kind<>'RENEWAL' OR successor."startsAt" IS DISTINCT FROM a."confirmedAt" OR successor."redeemedSessions"<>a."redeemedSessions" OR
  ptr."enrollmentId" IS NULL OR ptr."cycleNumber"<a."cycleNumber" OR
  (ptr."cycleNumber"=a."cycleNumber" AND (ptr."entitlementId"<>a."successorId" OR ptr."updatedAt" IS DISTINCT FROM a."confirmedAt")) THEN
  RAISE EXCEPTION 'Renewal activation source mismatch' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $fn$;

CREATE FUNCTION public.oak_initialize_first_package_pointer() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NEW.kind='FIRST' THEN
  INSERT INTO public.enrollment_current_package("enrollmentId","userId","entitlementId","updatedAt") VALUES(NEW."enrollmentId",NEW."userId",NEW.id,NEW."startsAt");
 END IF;
 RETURN NULL;
END $fn$;

CREATE TRIGGER current_package_guard BEFORE INSERT OR UPDATE ON public.enrollment_current_package FOR EACH ROW EXECUTE FUNCTION public.oak_guard_current_package();
CREATE TRIGGER renewal_context_guard BEFORE INSERT ON public.renewal_checkout_context FOR EACH ROW EXECUTE FUNCTION public.oak_guard_renewal_context();
CREATE TRIGGER renewal_context_immutable BEFORE UPDATE ON public.renewal_checkout_context FOR EACH ROW EXECUTE FUNCTION public.oak_guard_renewal_history();
CREATE TRIGGER renewal_activation_immutable BEFORE UPDATE ON public.renewal_activations FOR EACH ROW EXECUTE FUNCTION public.oak_guard_renewal_history();
CREATE TRIGGER first_package_pointer AFTER INSERT ON public.package_entitlements FOR EACH ROW EXECUTE FUNCTION public.oak_initialize_first_package_pointer();
CREATE CONSTRAINT TRIGGER renewal_checkout_context_required AFTER INSERT ON public.enrollment_checkouts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_check_renewal_consistency();
CREATE CONSTRAINT TRIGGER renewal_payment_consistency AFTER INSERT OR UPDATE ON public.enrollment_payments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_check_renewal_consistency();
CREATE CONSTRAINT TRIGGER renewal_package_consistency AFTER INSERT ON public.package_entitlements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_check_renewal_consistency();
CREATE CONSTRAINT TRIGGER renewal_pointer_consistency AFTER INSERT OR UPDATE ON public.enrollment_current_package DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_check_renewal_consistency();
CREATE CONSTRAINT TRIGGER renewal_activation_consistency AFTER INSERT ON public.renewal_activations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_check_renewal_consistency();

INSERT INTO public.enrollment_current_package("enrollmentId","userId","entitlementId","updatedAt")
 SELECT "enrollmentId","userId",id,"startsAt" FROM public.package_entitlements WHERE kind='FIRST';

REVOKE ALL ON FUNCTION public.oak_guard_renewal_history(),public.oak_guard_current_package(),public.oak_guard_renewal_context(),public.oak_check_renewal_consistency(),public.oak_initialize_first_package_pointer() FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_guard_renewal_history(),public.oak_guard_current_package(),public.oak_guard_renewal_context(),public.oak_check_renewal_consistency(),public.oak_initialize_first_package_pointer() FROM %I',r); END IF;
 END LOOP;
END $acl$;

-- Source-preserving first-only function replacements follow below. Existing
-- signatures, grants and operation hash/replay formulas remain unchanged.

CREATE OR REPLACE FUNCTION public.oak_guard_enrollment_records() RETURNS trigger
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
  IF offer.id IS NULL OR app.id IS NULL OR NOT offer.enabled OR app.stage<>'SUBMITTED' OR
   (NEW.purpose='FIRST' AND app.status<>'APPROVED') OR
   (NEW.purpose='RENEWAL' AND (app.status NOT IN('APPROVED','ENROLLED') OR NOT EXISTS(SELECT 1 FROM public.student_enrollments e WHERE e."applicationId"=app.id AND e."userId"=NEW."userId"))) OR NEW.purpose<>offer.purpose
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
  IF payment.id IS NULL OR payment.status<>'CONFIRMED' OR payment.purpose<>'FIRST' OR checkout."applicationId" IS DISTINCT FROM NEW."applicationId" THEN
   RAISE EXCEPTION 'Confirmed matching payment required' USING ERRCODE='23514';
  END IF;
 ELSIF TG_TABLE_NAME='package_entitlements' THEN
  SELECT p.* INTO payment FROM public.student_enrollments e
   JOIN public.enrollment_payments p ON p.id=e."paymentId" WHERE e.id=NEW."enrollmentId";
  IF NEW.kind='FIRST' AND (payment.id IS NULL OR payment.status<>'CONFIRMED' OR payment.purpose<>'FIRST' OR payment."decidedAt" IS DISTINCT FROM NEW."startsAt") THEN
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

GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
-- A deferred guard must retain private read authority even after an RPC returns
-- to its caller's role. This trigger-only function has no runtime/platform EXECUTE.
ALTER FUNCTION public.oak_check_renewal_consistency() OWNER TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE OR REPLACE FUNCTION public.oak_enrollment_offers() RETURNS SETOF public.training_offers
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app public.registration_applications;
BEGIN
 app:=public.oak_enrollment_student();
 INSERT INTO public.training_offers(id,code,"studentType","amountDueCentavos","includesUniform","updatedAt") VALUES
 ('00400000-0000-4000-8000-000000000001','MODULE_1_GROUP','NEW_WHITE_BELT',649900,true,now()),
 ('00400000-0000-4000-8000-000000000002','EXPERIENCED_GROUP_UNIFORM','EXPERIENCED',550000,true,now()),
 ('00400000-0000-4000-8000-000000000003','EXPERIENCED_GROUP_NO_UNIFORM','EXPERIENCED',399900,false,now())
 ON CONFLICT(code) DO NOTHING;
 RETURN QUERY SELECT o.* FROM public.training_offers o WHERE o.purpose='FIRST' AND o.enabled AND o."studentType"=app."studentType" ORDER BY o.code;
END $fn$;

CREATE OR REPLACE FUNCTION public.oak_enrollment_checkout(p_operation UUID,p_offer UUID,p_version INTEGER,
 p_frequency INTEGER,p_availability TEXT,p_program TEXT,p_destination JSONB)
RETURNS TABLE(outcome TEXT,"recordId" UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app public.registration_applications; offer public.training_offers; existing public.enrollment_checkouts;
 digest TEXT; created UUID:=gen_random_uuid();
BEGIN
 app:=public.oak_enrollment_student(false);
 IF p_operation IS NULL OR p_offer IS NULL OR p_version IS NULL OR p_version<1 OR p_frequency IS NULL
  OR p_frequency NOT IN(2,3) OR p_availability IS NULL OR p_availability NOT IN('weekday','weekend') THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::uuid; RETURN;
 END IF;
 digest:=encode(sha256(convert_to(jsonb_build_object('offer',p_offer,'version',p_version,'frequency',p_frequency,
  'availability',p_availability,'program',p_program)::text,'UTF8')),'hex');
 SELECT * INTO existing FROM public.enrollment_checkouts WHERE "operationId"=p_operation;
 IF existing.id IS NOT NULL THEN
  IF existing.purpose='FIRST' AND existing."userId"=app."userId" AND existing."payloadHash"=digest THEN
   RETURN QUERY SELECT 'OK'::text,existing.id;
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; END IF;
  RETURN;
 END IF;
 IF app.status<>'APPROVED' OR EXISTS(SELECT 1 FROM public.student_enrollments WHERE "userId"=app."userId")
  OR EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "userId"=app."userId" AND status='PENDING') THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 SELECT * INTO offer FROM public.training_offers WHERE id=p_offer FOR SHARE;
 IF offer.id IS NULL OR offer.purpose<>'FIRST' OR NOT offer.enabled OR offer.version<>p_version OR offer."studentType"<>app."studentType"
  OR (app."studentType"='NEW_WHITE_BELT' AND p_program IS NOT NULL)
  OR (app."studentType"='EXPERIENCED' AND (p_program IS NULL OR p_program NOT IN('kyorugi','poomsae','mixed'))) THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 BEGIN
  INSERT INTO public.enrollment_checkouts(id,"userId","applicationId","offerId","offerVersion","offerCode","studentType",
   "amountDueCentavos","includesUniform","paidSessions","bonusSessions","classMinutes",frequency,availability,program,
   "destinationSnapshot","operationId","payloadHash")
  VALUES(created,app."userId",app.id,offer.id,offer.version,offer.code,offer."studentType",offer."amountDueCentavos",
   offer."includesUniform",8,2,90,p_frequency,p_availability,p_program,p_destination,p_operation,digest);
 EXCEPTION WHEN unique_violation THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END;
 PERFORM public.oak_enrollment_audit('ENROLLMENT_CHECKOUT_CREATED',created,
  encode(sha256(convert_to(jsonb_build_object('operationId',p_operation,'offerVersion',p_version)::text,'UTF8')),'hex'));
 RETURN QUERY SELECT 'OK'::text,created;
END $fn$;

CREATE OR REPLACE FUNCTION public.oak_enrollment_submit(p_operation UUID,p_checkout UUID,p_method TEXT,p_amount INTEGER,p_reference TEXT)
RETURNS TABLE(outcome TEXT,"recordId" UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app public.registration_applications; checkout public.enrollment_checkouts; existing public.enrollment_payments;
 canonical TEXT; digest TEXT; created UUID:=gen_random_uuid(); constraint_name TEXT;
BEGIN
 app:=public.oak_enrollment_student(false);
 IF p_operation IS NULL OR p_checkout IS NULL OR p_method IS NULL OR p_method NOT IN('gcash','qr_ph')
  OR p_amount IS NULL OR p_amount<1 OR p_reference IS NULL OR char_length(p_reference)>200 THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::uuid; RETURN;
 END IF;
 -- The API trims JS whitespace first; SQL also trims ordinary surrounding spaces.
 p_reference:=btrim(p_reference);
 IF char_length(p_reference) NOT BETWEEN 1 AND 100 OR p_reference COLLATE "C" !~'^[ -~]+$' THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::uuid; RETURN;
 END IF;
 canonical:=upper(p_reference COLLATE "C");
 digest:=encode(sha256(convert_to(jsonb_build_object('checkout',p_checkout,'method',p_method,'amount',p_amount,
  'reference',canonical)::text,'UTF8')),'hex');
 SELECT * INTO existing FROM public.enrollment_payments WHERE "operationId"=p_operation;
 IF existing.id IS NOT NULL THEN
  IF existing.purpose='FIRST' AND existing."userId"=app."userId" AND existing."payloadHash"=digest THEN
   RETURN QUERY SELECT 'OK'::text,existing.id;
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; END IF;
  RETURN;
 END IF;
 IF app.status<>'APPROVED' OR EXISTS(SELECT 1 FROM public.student_enrollments WHERE "userId"=app."userId") THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 SELECT * INTO checkout FROM public.enrollment_checkouts WHERE id=p_checkout AND "userId"=app."userId";
 IF checkout.id IS NULL OR checkout.purpose<>'FIRST' OR checkout."applicationId"<>app.id THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 IF p_amount<>checkout."amountDueCentavos" THEN RETURN QUERY SELECT 'AMOUNT'::text,NULL::uuid; RETURN; END IF;
 IF EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "userId"=app."userId" AND status='PENDING') THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 BEGIN
  INSERT INTO public.enrollment_payments(id,"userId","checkoutId","amountSentCentavos",method,reference,"canonicalReference","operationId","payloadHash")
  VALUES(created,app."userId",checkout.id,p_amount,
   CASE WHEN p_method='gcash' THEN 'GCASH'::public."EnrollmentPaymentMethod" ELSE 'QR_PH'::public."EnrollmentPaymentMethod" END,
   p_reference,canonical,p_operation,digest);
 EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME;
  IF constraint_name='enrollment_payments_canonicalReference_key' THEN
   RETURN QUERY SELECT 'REFERENCE'::text,NULL::uuid;
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; END IF;
  RETURN;
 END;
 PERFORM public.oak_enrollment_audit('ENROLLMENT_PAYMENT_SUBMITTED',created,
  encode(sha256(convert_to(jsonb_build_object('operationId',p_operation,'checkoutId',checkout.id)::text,'UTF8')),'hex'));
 RETURN QUERY SELECT 'OK'::text,created;
END $fn$;

CREATE OR REPLACE FUNCTION public.oak_payment_decide(p_payment UUID,p_operation UUID,p_version INTEGER,
 p_decision TEXT,p_confirmed BOOLEAN,p_reason TEXT)
RETURNS TABLE(outcome TEXT,"recordId" UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); payment public.enrollment_payments;
 checkout public.enrollment_checkouts; app public.registration_applications;
 digest TEXT; enrollment_id UUID:=gen_random_uuid(); decided TIMESTAMPTZ(3); target UUID;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 PERFORM 1 FROM public.users WHERE id=actor AND role='ADMIN' FOR SHARE;
 IF NOT FOUND THEN
  RAISE EXCEPTION 'Admin required' USING ERRCODE='42501';
 END IF;
 IF p_payment IS NULL OR p_operation IS NULL OR p_version IS NULL OR p_version<1 OR
  p_decision IS NULL OR p_decision NOT IN('CONFIRM','REJECT') OR p_confirmed IS DISTINCT FROM true OR
  (p_reason IS NOT NULL AND (p_reason<>btrim(p_reason) OR char_length(p_reason) NOT BETWEEN 1 AND 300)) THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::uuid; RETURN;
 END IF;
 -- Global decision UUID first; Student lock then application then payment then audit
 -- matches checkout/submission ordering and serializes decisions with new claims.
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.payment.operation:'||p_operation::text,0));
 SELECT "userId" INTO target FROM public.enrollment_payments WHERE id=p_payment;
 IF target IS NULL THEN RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::uuid; RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.enrollment:'||target::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN
  RAISE EXCEPTION 'Session required' USING ERRCODE='28000';
 END IF;
 SELECT c.* INTO checkout FROM public.enrollment_checkouts c JOIN public.enrollment_payments p ON p."checkoutId"=c.id WHERE p.id=p_payment;
 SELECT * INTO app FROM public.registration_applications WHERE id=checkout."applicationId" FOR UPDATE;
 SELECT * INTO payment FROM public.enrollment_payments WHERE id=p_payment FOR UPDATE;
 IF payment.purpose<>'FIRST' THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN; END IF;
 digest:=encode(sha256(convert_to(jsonb_build_object('actor',actor,'payment',p_payment,'version',p_version,
  'decision',p_decision,'reason',p_reason)::text,'UTF8')),'hex');
 IF payment."decisionOperationId"=p_operation AND payment."decisionHash"=digest AND payment."decidedBy"=actor THEN
  RETURN QUERY SELECT 'OK'::text,payment.id; RETURN;
 END IF;
 IF payment.status<>'PENDING' OR payment.version<>p_version OR
  EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "decisionOperationId"=p_operation) OR
  app.id IS NULL OR app."userId"<>target OR app.stage<>'SUBMITTED' OR app.status<>'APPROVED' THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 IF p_decision='CONFIRM' THEN
  -- Lock the current Student eligibility so suspension cannot race the activation.
  PERFORM 1 FROM public.users WHERE id=target AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL FOR SHARE;
  IF NOT FOUND OR EXISTS(SELECT 1 FROM public.student_enrollments WHERE "userId"=target) OR
   checkout."amountDueCentavos"<>payment."amountSentCentavos" OR checkout."studentType"<>app."studentType" THEN
   RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
  END IF;
 END IF;
 decided:=clock_timestamp();
 UPDATE public.enrollment_payments SET status=CASE WHEN p_decision='CONFIRM' THEN 'CONFIRMED'::public."EnrollmentPaymentStatus"
  ELSE 'REJECTED'::public."EnrollmentPaymentStatus" END,version=version+1,"decisionOperationId"=p_operation,
  "decisionHash"=digest,"decidedBy"=actor,"decidedAt"=decided,reason=p_reason WHERE id=payment.id;
 IF p_decision='CONFIRM' THEN
  INSERT INTO public.student_enrollments(id,"userId","applicationId","paymentId","createdAt")
   VALUES(enrollment_id,target,app.id,payment.id,decided);
  INSERT INTO public.package_entitlements(id,"enrollmentId","userId","startsAt","endsAt","totalSessions","usedSessions")
   VALUES(gen_random_uuid(),enrollment_id,target,decided,public.oak_package_month_end(decided),10,0);
  UPDATE public.registration_applications SET status='ENROLLED',version=version+1,"updatedAt"=decided WHERE id=app.id;
 END IF;
 INSERT INTO public.payment_outcomes(id,"paymentId","userId",status,"createdAt") VALUES(gen_random_uuid(),payment.id,target,
  CASE WHEN p_decision='CONFIRM' THEN 'CONFIRMED'::public."EnrollmentPaymentStatus" ELSE 'REJECTED'::public."EnrollmentPaymentStatus" END,decided);
 -- Any outcome/audit failure aborts the whole transaction, including the grant.
 PERFORM public.oak_payment_audit(payment.id,digest);
 RETURN QUERY SELECT 'OK'::text,payment.id;
END $fn$;

CREATE OR REPLACE FUNCTION public.oak_training_offers() RETURNS SETOF public.training_offers
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=public.oak_current_user_id() AND u.role='ADMIN') THEN
  RAISE EXCEPTION 'Admin session required' USING ERRCODE='42501';
 END IF;
 INSERT INTO public.training_offers(id,code,"studentType","amountDueCentavos","includesUniform","updatedAt") VALUES
 ('00400000-0000-4000-8000-000000000001','MODULE_1_GROUP','NEW_WHITE_BELT',649900,true,now()),
 ('00400000-0000-4000-8000-000000000002','EXPERIENCED_GROUP_UNIFORM','EXPERIENCED',550000,true,now()),
 ('00400000-0000-4000-8000-000000000003','EXPERIENCED_GROUP_NO_UNIFORM','EXPERIENCED',399900,false,now())
 ON CONFLICT(code) DO NOTHING;
 RETURN QUERY SELECT o.* FROM public.training_offers o WHERE o.purpose='FIRST' AND o.code IN('MODULE_1_GROUP','EXPERIENCED_GROUP_UNIFORM','EXPERIENCED_GROUP_NO_UNIFORM')
  ORDER BY CASE o.code WHEN 'MODULE_1_GROUP' THEN 1 WHEN 'EXPERIENCED_GROUP_UNIFORM' THEN 2 ELSE 3 END;
END $fn$;

CREATE OR REPLACE FUNCTION public.oak_training_fee(p_offer UUID,p_version INTEGER,p_amount INTEGER,p_confirmed BOOLEAN)
RETURNS TABLE(outcome TEXT,"recordId" UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); offer public.training_offers;
 head TEXT; recorded TIMESTAMPTZ(3); payload TEXT; digest TEXT;
BEGIN
 PERFORM 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Admin session required' USING ERRCODE='42501'; END IF;
 IF p_offer IS NULL OR p_version IS NULL OR p_version<1 OR p_amount IS NULL OR p_amount<1 OR p_confirmed IS DISTINCT FROM true THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::uuid; RETURN;
 END IF;
 SELECT o.* INTO offer FROM public.training_offers o WHERE o.id=p_offer AND o.purpose='FIRST'
  AND o.code IN('MODULE_1_GROUP','EXPERIENCED_GROUP_UNIFORM','EXPERIENCED_GROUP_NO_UNIFORM') FOR UPDATE;
 IF offer.id IS NULL THEN RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::uuid; RETURN; END IF;
 IF offer.version<>p_version OR offer.version=2147483647 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN; END IF;
 IF offer."amountDueCentavos"=p_amount THEN RETURN QUERY SELECT 'OK'::text,offer.id; RETURN; END IF;
 UPDATE public.training_offers o SET "amountDueCentavos"=p_amount,version=o.version+1,"updatedAt"=clock_timestamp() WHERE o.id=offer.id;
 -- Same approved UTC millisecond chain formula as oak_guard_audit_insert.
 payload:=encode(sha256(convert_to(jsonb_build_object('version',p_version,'oldCentavos',offer."amountDueCentavos",'newCentavos',p_amount)::text,'UTF8')),'hex');
 head:=public.oak_audit_head(); recorded:=clock_timestamp();
 digest:=encode(sha256(convert_to(head||to_char(recorded AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||
  actor::text||'TRAINING_OFFER_FEE_UPDATED'||'TrainingOffer'||offer.id::text||payload,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
 VALUES(gen_random_uuid(),recorded,actor,'TRAINING_OFFER_FEE_UPDATED','TrainingOffer',offer.id::text,payload,head,digest);
 RETURN QUERY SELECT 'OK'::text,offer.id;
END $fn$;

CREATE OR REPLACE FUNCTION public.oak_payment_receipt_stage(p_mode TEXT,p_operation UUID,p_checkout UUID,p_meta JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); old public.payment_receipts;
 checkout public.enrollment_checkouts; rid UUID:=gen_random_uuid(); mime TEXT; bytes INTEGER; w INTEGER; h INTEGER; digest TEXT;
BEGIN
 PERFORM public.oak_enrollment_student(false);
 IF p_mode IS NULL OR p_mode NOT IN('prepare','ready','cleanup','cleaned') OR p_operation IS NULL OR p_checkout IS NULL
  OR p_meta IS NULL OR jsonb_typeof(p_meta)<>'object' OR octet_length(p_meta::text)>1024
  OR p_meta-ARRAY['mimeType','byteSize','width','height','checksum']<>'{}'::jsonb THEN
  RAISE EXCEPTION 'Invalid receipt request' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(p_meta->'mimeType') IS DISTINCT FROM 'string' OR jsonb_typeof(p_meta->'checksum') IS DISTINCT FROM 'string'
  OR jsonb_typeof(p_meta->'byteSize') IS DISTINCT FROM 'number' OR jsonb_typeof(p_meta->'width') IS DISTINCT FROM 'number'
  OR jsonb_typeof(p_meta->'height') IS DISTINCT FROM 'number' THEN
  RAISE EXCEPTION 'Invalid receipt metadata' USING ERRCODE='22023'; END IF;
 BEGIN
  mime:=p_meta->>'mimeType'; digest:=p_meta->>'checksum';
  bytes:=(p_meta->>'byteSize')::integer; w:=(p_meta->>'width')::integer; h:=(p_meta->>'height')::integer;
 EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RAISE EXCEPTION 'Invalid receipt metadata' USING ERRCODE='22023'; END;
 IF mime IS NULL OR mime NOT IN('image/png','image/jpeg') OR digest IS NULL OR digest!~'^[0-9a-f]{64}$'
  OR bytes IS NULL OR bytes NOT BETWEEN 5120 AND 5242880 OR w IS NULL OR h IS NULL
  OR w NOT BETWEEN 400 AND 8192 OR h NOT BETWEEN 400 AND 8192 OR w::bigint*h>16000000 THEN
  RAISE EXCEPTION 'Invalid receipt metadata' USING ERRCODE='22023'; END IF;
 SELECT * INTO checkout FROM public.enrollment_checkouts WHERE id=p_checkout AND purpose='FIRST' AND "userId"=actor FOR UPDATE;
 IF checkout.id IS NULL THEN RAISE EXCEPTION 'Own checkout required' USING ERRCODE='42501'; END IF;
 SELECT * INTO old FROM public.payment_receipts WHERE "operationId"=p_operation FOR UPDATE;
 IF old.id IS NOT NULL THEN
  IF old."userId"<>actor OR old."checkoutId"<>p_checkout OR old."mimeType"<>mime OR old.checksum<>digest
   OR old."byteSize"<>bytes OR old.width<>w OR old.height<>h THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  IF p_mode='prepare' THEN
   RETURN jsonb_build_object('outcome',CASE WHEN old.state='READY' THEN 'READY' ELSE 'CONFLICT' END,'id',old.id,'key',old."objectKey");
  ELSIF p_mode='ready' AND old.state='PENDING' THEN
   UPDATE public.payment_receipts SET state='READY',"readyAt"=clock_timestamp() WHERE id=old.id;
   RETURN jsonb_build_object('outcome','OK','id',old.id);
  ELSIF p_mode='ready' AND old.state='READY' THEN RETURN jsonb_build_object('outcome','READY','id',old.id);
  ELSIF p_mode='cleanup' AND old.state<>'READY' AND old."paymentId" IS NULL THEN
   UPDATE public.payment_receipts SET state='FAILED',"cleanupPending"=true WHERE id=old.id;
   RETURN jsonb_build_object('outcome','OK','id',old.id,'key',old."objectKey");
  ELSIF p_mode='cleaned' AND old.state='FAILED' THEN
   UPDATE public.payment_receipts SET "cleanupPending"=false WHERE id=old.id;
   RETURN jsonb_build_object('outcome','OK','id',old.id);
  END IF;
  RETURN jsonb_build_object('outcome','CONFLICT');
 END IF;
 IF p_mode<>'prepare' THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 PERFORM public.oak_enrollment_student(true);
 IF EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "userId"=actor AND status='PENDING') OR
  (SELECT count(*) FROM public.payment_receipts WHERE "userId"=actor AND "createdAt">clock_timestamp()-INTERVAL '1 day')>=10 THEN
  RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 INSERT INTO public.payment_receipts(id,"operationId","userId","checkoutId","amountDueCentavos","objectKey","mimeType","byteSize",checksum,width,height)
 VALUES(rid,p_operation,actor,p_checkout,checkout."amountDueCentavos",actor::text||'/'||rid::text||CASE WHEN mime='image/png' THEN '.png' ELSE '.jpg' END,mime,bytes,digest,w,h);
 RETURN jsonb_build_object('outcome','OK','id',rid,'key',actor::text||'/'||rid::text||CASE WHEN mime='image/png' THEN '.png' ELSE '.jpg' END);
END $fn$;

CREATE OR REPLACE FUNCTION public.oak_enrollment_submit_with_receipt(p_operation UUID,p_checkout UUID,p_method TEXT,p_amount INTEGER,p_reference TEXT,p_receipt UUID)
RETURNS TABLE(outcome TEXT,"recordId" UUID) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); existing public.enrollment_payments;
 image public.payment_receipts; linked UUID; result RECORD;
BEGIN
 PERFORM public.oak_enrollment_student(false);
 SELECT * INTO existing FROM public.enrollment_payments WHERE "operationId"=p_operation;
 IF existing.id IS NOT NULL THEN
  SELECT id INTO linked FROM public.payment_receipts WHERE "paymentId"=existing.id;
  IF existing.purpose<>'FIRST' OR existing."userId"<>actor OR linked IS DISTINCT FROM p_receipt THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN; END IF;
  RETURN QUERY SELECT * FROM public.oak_enrollment_submit(p_operation,p_checkout,p_method,p_amount,p_reference); RETURN;
 END IF;
 PERFORM public.oak_enrollment_student(true);
 IF p_receipt IS NULL THEN RETURN QUERY SELECT 'INVALID'::text,NULL::uuid; RETURN; END IF;
 SELECT * INTO image FROM public.payment_receipts WHERE id=p_receipt AND "userId"=actor AND "checkoutId"=p_checkout FOR UPDATE;
 IF image.id IS NULL OR image.state<>'READY' OR image."paymentId" IS NOT NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN; END IF;
 SELECT * INTO result FROM public.oak_enrollment_submit(p_operation,p_checkout,p_method,p_amount,p_reference);
 IF result.outcome='OK' THEN
  UPDATE public.payment_receipts SET "paymentId"=result."recordId" WHERE id=image.id;
 END IF;
 RETURN QUERY SELECT result.outcome::text,result."recordId"::uuid;
END $fn$;

-- Lazy initialization follows the original catalog pattern: no global offer seed
-- is committed during migration or silently adopted by disposable fixture cleanup.
CREATE FUNCTION public.oak_renewal_offer_defaults() RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 INSERT INTO public.training_offers(id,code,purpose,"studentType","amountDueCentavos","includesUniform",enabled,"updatedAt") VALUES
 ('00700000-0000-4000-8000-000000000001','MODULE_1_GROUP_RENEWAL','RENEWAL','NEW_WHITE_BELT',399900,false,false,now()),
 ('00700000-0000-4000-8000-000000000002','MODULE_2_GROUP_RENEWAL','RENEWAL','NEW_WHITE_BELT',399900,false,false,now()),
 ('00700000-0000-4000-8000-000000000003','EXPERIENCED_GROUP_RENEWAL','RENEWAL','EXPERIENCED',399900,false,false,now())
 ON CONFLICT(code) DO NOTHING;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_renewal_offer_defaults() FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_renewal_offer_defaults() FROM %I',r); END IF;
 END LOOP;
END $acl$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
