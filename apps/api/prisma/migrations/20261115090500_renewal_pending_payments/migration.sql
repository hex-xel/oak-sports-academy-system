-- T015: exact own Pending claims and original submission recovery. No decision/activation/spending RPC.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;

-- Payment identity/amount/reference/time and its one-time receipt link are already immutable.
-- Reconstruct the original Pending acknowledgement, never mislabel a later decision as a new submission.
CREATE FUNCTION public.oak_renewal_payment_receipt(p_payment UUID) RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT jsonb_build_object('id',p.id,'checkoutId',p."checkoutId",'operationId',p."operationId",'purpose','RENEWAL',
  'version',1,'status','Pending','method',CASE p.method WHEN 'GCASH' THEN 'gcash' ELSE 'qr_ph' END,
  'amountSentCentavos',p."amountSentCentavos",'reference',p.reference,'receiptId',r.id,
  'createdAt',to_char(p."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'decidedAt',NULL,'reason',NULL)
 FROM public.enrollment_payments p JOIN public.payment_receipts r ON r."paymentId"=p.id AND r."checkoutId"=p."checkoutId" AND r."userId"=p."userId"
 WHERE p.id=p_payment AND p."userId"=public.oak_current_user_id() AND p.purpose='RENEWAL'
$fn$;

CREATE FUNCTION public.oak_renewal_payment_audit(p_payment UUID) RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); head TEXT; saved TIMESTAMPTZ(3); payload TEXT; digest TEXT;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.enrollment_payments WHERE id=p_payment AND "userId"=actor AND purpose='RENEWAL' AND status='PENDING') THEN
  RAISE EXCEPTION 'Own Pending payment required' USING ERRCODE='42501'; END IF;
 payload:=encode(sha256(convert_to(jsonb_build_object('paymentId',p_payment)::text,'UTF8')),'hex');
 head:=public.oak_audit_head();saved:=clock_timestamp();
 digest:=encode(sha256(convert_to(head||to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||actor::text||
  'RENEWAL_PAYMENT_SUBMITTED'||'RenewalPayment'||p_payment::text||payload,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
 VALUES(gen_random_uuid(),saved,actor,'RENEWAL_PAYMENT_SUBMITTED','RenewalPayment',p_payment::text,payload,head,digest);
END $fn$;

CREATE FUNCTION public.oak_renewal_submit(p_operation UUID,p_checkout UUID,p_method TEXT,p_amount INTEGER,p_reference TEXT,p_receipt UUID,p_destination JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); c public.enrollment_checkouts; old public.enrollment_payments; image public.payment_receipts;
 canonical TEXT; digest TEXT; target UUID:=gen_random_uuid(); constraint_name TEXT; linked UUID;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF p_operation IS NULL OR p_checkout IS NULL OR p_receipt IS NULL OR p_method IS NULL OR p_method NOT IN('gcash','qr_ph')
  OR p_amount IS NULL OR p_amount<1 OR p_reference IS NULL OR char_length(p_reference)>200 THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 p_reference:=btrim(p_reference);
 IF char_length(p_reference) NOT BETWEEN 1 AND 100 OR p_reference COLLATE "C" !~'^[ -~]+$' THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 canonical:=upper(p_reference COLLATE "C");
 digest:=encode(sha256(convert_to(jsonb_build_object('checkout',p_checkout,'method',p_method,'amount',p_amount,'reference',canonical,'receipt',p_receipt)::text,'UTF8')),'hex');
 -- Same Student gate as assessment/current-package/receipt writers; global indexes arbitrate other Students/kinds.
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||actor::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-payment-operation:'||p_operation::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT * INTO old FROM public.enrollment_payments WHERE "operationId"=p_operation;
 IF old.id IS NOT NULL THEN
  SELECT id INTO linked FROM public.payment_receipts WHERE "paymentId"=old.id;
  IF old.purpose='RENEWAL' AND old."userId"=actor AND old."payloadHash"=digest AND linked=p_receipt THEN
   RETURN jsonb_build_object('outcome','OK','receipt',public.oak_renewal_payment_receipt(old.id)); END IF;
  RETURN jsonb_build_object('outcome','CONFLICT');
 END IF;
 SELECT * INTO c FROM public.enrollment_checkouts WHERE id=p_checkout AND "userId"=actor AND purpose='RENEWAL' FOR UPDATE;
 IF c.id IS NULL OR NOT public.oak_renewal_receipt_current(p_checkout) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 IF p_amount<>c."amountDueCentavos" THEN RETURN jsonb_build_object('outcome','AMOUNT'); END IF;
 -- Trusted API configuration is compared again inside the locked mutation, not accepted as client authority.
 IF p_destination IS NULL OR p_destination IS DISTINCT FROM c."destinationSnapshot" THEN RETURN jsonb_build_object('outcome','DESTINATION'); END IF;
 SELECT * INTO image FROM public.payment_receipts WHERE id=p_receipt AND "userId"=actor AND "checkoutId"=c.id FOR UPDATE;
 IF image.id IS NULL OR image.state<>'READY' OR image."cleanupPending" OR image."paymentId" IS NOT NULL OR image."amountDueCentavos"<>p_amount THEN
  RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 BEGIN
  INSERT INTO public.enrollment_payments(id,"userId","checkoutId",purpose,"amountSentCentavos",method,reference,"canonicalReference","operationId","payloadHash")
  VALUES(target,actor,c.id,'RENEWAL',p_amount,CASE p_method WHEN 'gcash' THEN 'GCASH'::public."EnrollmentPaymentMethod" ELSE 'QR_PH'::public."EnrollmentPaymentMethod" END,
   p_reference,canonical,p_operation,digest);
 EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS constraint_name=CONSTRAINT_NAME;
  RETURN jsonb_build_object('outcome',CASE WHEN constraint_name='enrollment_payments_canonicalReference_key' THEN 'REFERENCE' ELSE 'CONFLICT' END);
 END;
 UPDATE public.payment_receipts SET "paymentId"=target WHERE id=image.id;
 PERFORM public.oak_renewal_payment_audit(target);
 RETURN jsonb_build_object('outcome','OK','receipt',public.oak_renewal_payment_receipt(target));
END $fn$;

CREATE FUNCTION public.oak_renewal_payment_operation(p_operation UUID) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); target UUID;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 SELECT id INTO target FROM public.enrollment_payments WHERE "operationId"=p_operation AND "userId"=actor AND purpose='RENEWAL';
 RETURN public.oak_renewal_payment_receipt(target);
END $fn$;

REVOKE ALL ON FUNCTION public.oak_renewal_payment_receipt(UUID),public.oak_renewal_payment_audit(UUID),public.oak_renewal_submit(UUID,UUID,TEXT,INTEGER,TEXT,UUID,JSONB),public.oak_renewal_payment_operation(UUID) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_renewal_submit(UUID,UUID,TEXT,INTEGER,TEXT,UUID,JSONB),public.oak_renewal_payment_operation(UUID) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE r TEXT; BEGIN FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_renewal_payment_receipt(UUID),public.oak_renewal_payment_audit(UUID),public.oak_renewal_submit(UUID,UUID,TEXT,INTEGER,TEXT,UUID,JSONB),public.oak_renewal_payment_operation(UUID) FROM %I',r); END IF;
END LOOP; END $acl$;
COMMIT;
