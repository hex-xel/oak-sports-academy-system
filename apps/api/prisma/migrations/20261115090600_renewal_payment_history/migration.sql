-- T016 returning-screen reconciliation; read-only own payment history, no decisions or activation.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_renewal_payments(p_cursor UUID,p_limit INTEGER) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); anchor public.enrollment_payments; items JSONB; next_id UUID;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 IF p_cursor IS NOT NULL THEN
  SELECT * INTO anchor FROM public.enrollment_payments WHERE id=p_cursor AND "userId"=actor AND purpose='RENEWAL';
  IF anchor.id IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',p.id,'checkoutId',p."checkoutId",'operationId',p."operationId",'purpose','RENEWAL',
  'version',p.version,'status',CASE p.status WHEN 'PENDING' THEN 'Pending' WHEN 'CONFIRMED' THEN 'Confirmed' ELSE 'Rejected' END,
  'method',CASE p.method WHEN 'GCASH' THEN 'gcash' ELSE 'qr_ph' END,'amountSentCentavos',p."amountSentCentavos",'reference',p.reference,
  'receiptId',p.receipt_id,'createdAt',to_char(p."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'decidedAt',CASE WHEN p."decidedAt" IS NULL THEN NULL ELSE to_char(p."decidedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,'reason',p.reason)
  ORDER BY p."createdAt" DESC,p.id DESC),'[]'::jsonb) INTO items
 FROM (SELECT pay.*,r.id AS receipt_id FROM public.enrollment_payments pay JOIN public.payment_receipts r ON r."paymentId"=pay.id AND r."userId"=pay."userId"
  WHERE pay."userId"=actor AND pay.purpose='RENEWAL' AND (p_cursor IS NULL OR (pay."createdAt",pay.id)<(anchor."createdAt",anchor.id))
  ORDER BY pay."createdAt" DESC,pay.id DESC LIMIT p_limit+1) p;
 IF jsonb_array_length(items)>p_limit THEN next_id:=(items->(p_limit-1)->>'id')::uuid;items:=items-p_limit; END IF;
 RETURN jsonb_build_object('outcome','OK','studentId',actor,'items',items,'nextCursor',next_id);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_renewal_payments(UUID,INTEGER) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_renewal_payments(UUID,INTEGER) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE r TEXT; BEGIN FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_renewal_payments(UUID,INTEGER) FROM %I',r); END IF;
END LOOP; END $acl$;
COMMIT;
