-- Own image staging only; required claim attachment follows in R004.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
CREATE FUNCTION public.oak_payment_receipt_stage(p_mode TEXT,p_operation UUID,p_checkout UUID,p_meta JSONB)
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
 SELECT * INTO checkout FROM public.enrollment_checkouts WHERE id=p_checkout AND "userId"=actor FOR UPDATE;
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
-- CREATE as postgres then transfer through the existing reviewed role preparation.
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
ALTER FUNCTION public.oak_payment_receipt_stage(TEXT,UUID,UUID,JSONB) OWNER TO oak_enrollment_owner;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
REVOKE ALL ON FUNCTION public.oak_payment_receipt_stage(TEXT,UUID,UUID,JSONB) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_payment_receipt_stage(TEXT,UUID,UUID,JSONB) TO oak_runtime;
DO $secure$ DECLARE principal TEXT; BEGIN
 FOREACH principal IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=principal) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_payment_receipt_stage(TEXT,UUID,UUID,JSONB) FROM %I',principal);
  END IF;
 END LOOP;
END $secure$;
COMMIT;
