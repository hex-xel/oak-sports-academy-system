-- Require image evidence for new runtime claims; preserve exact historical replay.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
CREATE FUNCTION public.oak_enrollment_submit_with_receipt(p_operation UUID,p_checkout UUID,p_method TEXT,p_amount INTEGER,p_reference TEXT,p_receipt UUID)
RETURNS TABLE(outcome TEXT,"recordId" UUID) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); existing public.enrollment_payments;
 image public.payment_receipts; linked UUID; result RECORD;
BEGIN
 PERFORM public.oak_enrollment_student(false);
 SELECT * INTO existing FROM public.enrollment_payments WHERE "operationId"=p_operation;
 IF existing.id IS NOT NULL THEN
  SELECT id INTO linked FROM public.payment_receipts WHERE "paymentId"=existing.id;
  IF existing."userId"<>actor OR linked IS DISTINCT FROM p_receipt THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN; END IF;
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
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
ALTER FUNCTION public.oak_enrollment_submit_with_receipt(UUID,UUID,TEXT,INTEGER,TEXT,UUID) OWNER TO oak_enrollment_owner;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
REVOKE ALL ON FUNCTION public.oak_enrollment_submit(UUID,UUID,TEXT,INTEGER,TEXT) FROM oak_runtime;
REVOKE ALL ON FUNCTION public.oak_enrollment_submit_with_receipt(UUID,UUID,TEXT,INTEGER,TEXT,UUID) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_enrollment_submit_with_receipt(UUID,UUID,TEXT,INTEGER,TEXT,UUID) TO oak_runtime;
DO $secure$ DECLARE principal TEXT; BEGIN
 FOREACH principal IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=principal) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_enrollment_submit_with_receipt(UUID,UUID,TEXT,INTEGER,TEXT,UUID) FROM %I',principal);
  END IF;
 END LOOP;
END $secure$;
COMMIT;
