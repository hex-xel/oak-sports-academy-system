-- T016: durable delivery intent, bounded post-commit lease and private delivery receipts.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
ALTER TABLE public.payment_outcome_deliveries ADD COLUMN "leaseId" UUID,
 ADD COLUMN "leaseExpiresAt" TIMESTAMPTZ(3), ADD COLUMN "firstAttemptAt" TIMESTAMPTZ(3);
ALTER TABLE public.payment_outcome_deliveries ADD CONSTRAINT payment_delivery_lease CHECK (
 ("leaseId" IS NULL AND "leaseExpiresAt" IS NULL) OR
 ("leaseId" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL AND state='PENDING' AND "firstAttemptAt" IS NOT NULL));

CREATE FUNCTION public.oak_payment_delivery_intent() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 INSERT INTO public.payment_outcome_deliveries(id,"outcomeId","idempotencyKey")
 VALUES(gen_random_uuid(),NEW.id,'payment-outcome/'||NEW.id::text);
 RETURN NEW;
END $fn$;
CREATE TRIGGER payment_outcome_delivery_intent AFTER INSERT ON public.payment_outcomes
 FOR EACH ROW EXECUTE FUNCTION public.oak_payment_delivery_intent();
-- Old durable outcomes become explicitly retryable; migration never sends emails.
INSERT INTO public.payment_outcome_deliveries(id,"outcomeId","idempotencyKey")
 SELECT gen_random_uuid(),o.id,'payment-outcome/'||o.id::text FROM public.payment_outcomes o
 ON CONFLICT("outcomeId") DO NOTHING;

CREATE FUNCTION public.oak_payment_delivery_status(p_payment UUID,p_delivery UUID DEFAULT NULL)
RETURNS TABLE(id UUID,state TEXT,"attemptCount" INTEGER,"reasonCode" TEXT,"acceptedAt" TIMESTAMPTZ)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=public.oak_current_user_id() AND role='ADMIN') THEN
  RAISE EXCEPTION 'Admin session required' USING ERRCODE='42501';
 END IF;
 RETURN QUERY SELECT d.id,d.state::text,d."attemptCount",d."reasonCode"::text,d."acceptedAt"
  FROM public.payment_outcome_deliveries d JOIN public.payment_outcomes o ON o.id=d."outcomeId"
  WHERE o."paymentId"=p_payment AND (p_delivery IS NULL OR d.id=p_delivery);
END $fn$;

CREATE FUNCTION public.oak_payment_delivery_claim(p_payment UUID,p_delivery UUID,p_retry BOOLEAN)
RETURNS TABLE(id UUID,"leaseId" UUID,"idempotencyKey" TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE delivery public.payment_outcome_deliveries; claimed UUID:=gen_random_uuid();
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=public.oak_current_user_id() AND role='ADMIN') THEN
  RAISE EXCEPTION 'Admin session required' USING ERRCODE='42501';
 END IF;
 SELECT d.* INTO delivery FROM public.payment_outcome_deliveries d JOIN public.payment_outcomes o ON o.id=d."outcomeId"
  WHERE o."paymentId"=p_payment AND (p_delivery IS NULL OR d.id=p_delivery) FOR UPDATE OF d;
 IF delivery.id IS NULL THEN RAISE EXCEPTION 'Matching delivery required' USING ERRCODE='42501'; END IF;
 IF delivery.state='SENT' OR delivery."leaseExpiresAt">clock_timestamp() OR
  (p_retry IS DISTINCT FROM true AND delivery."attemptCount">0) THEN RETURN; END IF;
 -- Resend retains idempotency keys for 24h. Leave a 1h margin and never silently
 -- mint a fresh key after an ambiguous send or retry beyond the supported window.
 IF delivery."attemptCount">=3 OR delivery."firstAttemptAt"<clock_timestamp()-INTERVAL '23 hours' THEN
  UPDATE public.payment_outcome_deliveries SET state='FAILED',"leaseId"=NULL,"leaseExpiresAt"=NULL,
   "reasonCode"=CASE WHEN delivery."attemptCount">=3 THEN 'RETRY_LIMIT' ELSE 'RETRY_WINDOW_EXPIRED' END WHERE payment_outcome_deliveries.id=delivery.id;
  RETURN;
 END IF;
 UPDATE public.payment_outcome_deliveries SET state='PENDING',"attemptCount"="attemptCount"+1,
  "firstAttemptAt"=coalesce("firstAttemptAt",clock_timestamp()),"leaseId"=claimed,
  "leaseExpiresAt"=clock_timestamp()+INTERVAL '30 seconds',"reasonCode"=NULL WHERE payment_outcome_deliveries.id=delivery.id;
 RETURN QUERY SELECT delivery.id,claimed,delivery."idempotencyKey"::text;
END $fn$;

CREATE FUNCTION public.oak_payment_delivery_result(p_payment UUID,p_delivery UUID,p_lease UUID,p_provider TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=public.oak_current_user_id() AND role='ADMIN') THEN
  RAISE EXCEPTION 'Admin session required' USING ERRCODE='42501';
 END IF;
 IF p_provider IS NOT NULL AND p_provider!~'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
  RAISE EXCEPTION 'Invalid provider receipt' USING ERRCODE='22023';
 END IF;
 UPDATE public.payment_outcome_deliveries d SET state=CASE WHEN p_provider IS NULL THEN 'FAILED'::public."RegistrationEmailState" ELSE 'SENT'::public."RegistrationEmailState" END,
  "providerId"=p_provider,"acceptedAt"=CASE WHEN p_provider IS NULL THEN NULL ELSE clock_timestamp() END,
  "reasonCode"=CASE WHEN p_provider IS NULL THEN 'PROVIDER_UNAVAILABLE' ELSE NULL END,"leaseId"=NULL,"leaseExpiresAt"=NULL
 WHERE d.id=p_delivery AND d."leaseId"=p_lease AND d."leaseExpiresAt">clock_timestamp()
  AND EXISTS(SELECT 1 FROM public.payment_outcomes o WHERE o.id=d."outcomeId" AND o."paymentId"=p_payment);
 RETURN FOUND;
END $fn$;

GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
DO $secure$
DECLARE f RECORD; platform_role TEXT;
BEGIN
 FOR f IN SELECT p.oid::regprocedure AS signature,p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='public' AND p.proname IN('oak_payment_delivery_intent','oak_payment_delivery_status','oak_payment_delivery_claim','oak_payment_delivery_result') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,oak_runtime',f.signature);
  FOREACH platform_role IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=platform_role) THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f.signature,platform_role); END IF;
  END LOOP;
  IF f.proname<>'oak_payment_delivery_intent' THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO oak_runtime',f.signature); END IF;
  EXECUTE format('ALTER FUNCTION %s OWNER TO oak_enrollment_owner',f.signature);
 END LOOP;
END $secure$;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
