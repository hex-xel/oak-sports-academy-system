-- Fix SQLSTATE42702: RETURNS TABLE id is also a PL/pgSQL output variable.
-- Qualify all table reads in status/claim; preserve applied90400 and existing owner/ACLs.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE OR REPLACE FUNCTION public.oak_payment_delivery_status(p_payment UUID,p_delivery UUID DEFAULT NULL)
RETURNS TABLE(id UUID,state TEXT,"attemptCount" INTEGER,"reasonCode" TEXT,"acceptedAt" TIMESTAMPTZ)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=public.oak_current_user_id() AND u.role='ADMIN') THEN
  RAISE EXCEPTION 'Admin session required' USING ERRCODE='42501';
 END IF;
 RETURN QUERY SELECT d.id,d.state::text,d."attemptCount",d."reasonCode"::text,d."acceptedAt"
  FROM public.payment_outcome_deliveries d JOIN public.payment_outcomes o ON o.id=d."outcomeId"
  WHERE o."paymentId"=p_payment AND (p_delivery IS NULL OR d.id=p_delivery);
END $fn$;

CREATE OR REPLACE FUNCTION public.oak_payment_delivery_claim(p_payment UUID,p_delivery UUID,p_retry BOOLEAN)
RETURNS TABLE(id UUID,"leaseId" UUID,"idempotencyKey" TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE delivery public.payment_outcome_deliveries; claimed UUID:=gen_random_uuid();
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=public.oak_current_user_id() AND u.role='ADMIN') THEN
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
  UPDATE public.payment_outcome_deliveries AS d SET state='FAILED',"leaseId"=NULL,"leaseExpiresAt"=NULL,
   "reasonCode"=CASE WHEN delivery."attemptCount">=3 THEN 'RETRY_LIMIT' ELSE 'RETRY_WINDOW_EXPIRED' END WHERE d.id=delivery.id;
  RETURN;
 END IF;
 UPDATE public.payment_outcome_deliveries AS d SET state='PENDING',"attemptCount"=d."attemptCount"+1,
  "firstAttemptAt"=coalesce(d."firstAttemptAt",clock_timestamp()),"leaseId"=claimed,
  "leaseExpiresAt"=clock_timestamp()+INTERVAL '30 seconds',"reasonCode"=NULL WHERE d.id=delivery.id;
 RETURN QUERY SELECT delivery.id,claimed,delivery."idempotencyKey"::text;
END $fn$;

COMMIT;
