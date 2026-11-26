BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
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
   OR app."userId"<>NEW."userId" OR (app."studentType"<>offer."studentType" AND NOT (
    NEW.purpose='RENEWAL' AND app."studentType"='NEW_WHITE_BELT' AND offer."studentType"='EXPERIENCED'
    AND offer.code='EXPERIENCED_GROUP_RENEWAL' AND public.oak_module_regular_transition_source(NEW."userId") IS NOT NULL))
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
CREATE FUNCTION public.oak_check_module_regular_quote() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NEW.purpose='RENEWAL' AND NEW."studentType"='EXPERIENCED' AND EXISTS(
  SELECT 1 FROM public.registration_applications WHERE id=NEW."applicationId" AND "studentType"='NEW_WHITE_BELT')
  AND (NEW."offerCode"<>'EXPERIENCED_GROUP_RENEWAL' OR NOT EXISTS(
   SELECT 1 FROM public.module_regular_quote_sources s WHERE s."checkoutId"=NEW.id AND s."studentId"=NEW."userId")) THEN
  RAISE EXCEPTION 'Module transition quote evidence required' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $fn$;
CREATE CONSTRAINT TRIGGER module_regular_quote_required AFTER INSERT ON public.enrollment_checkouts
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_check_module_regular_quote();
REVOKE ALL ON FUNCTION public.oak_check_module_regular_quote() FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE principal text; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_check_module_regular_quote() FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
