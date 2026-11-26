-- T014: own renewal receipt intent lifecycle/private content; payment submission stays closed.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
ALTER TABLE public.payment_receipts ADD COLUMN "cleanupNotBefore" TIMESTAMPTZ(3),
 ADD CONSTRAINT renewal_receipt_cleanup_time CHECK("cleanupNotBefore" IS NULL OR
 (state='FAILED' AND isfinite("cleanupNotBefore") AND "cleanupNotBefore">="createdAt"));
CREATE OR REPLACE FUNCTION public.oak_guard_payment_receipt() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE retiring BOOLEAN:=false;
BEGIN
 IF TG_OP='UPDATE' THEN
  retiring:=OLD."paymentId" IS NULL AND NEW."paymentId" IS NULL AND NEW.state='FAILED' AND NEW."readyAt" IS NULL AND NEW."cleanupPending"
   AND NEW."cleanupNotBefore" IS NOT NULL AND EXISTS(SELECT 1 FROM public.enrollment_checkouts c WHERE c.id=OLD."checkoutId" AND c."userId"=OLD."userId" AND c.purpose='RENEWAL');
  IF ROW(NEW.id,NEW."operationId",NEW."userId",NEW."checkoutId",NEW."amountDueCentavos",NEW."objectKey",NEW."mimeType",NEW."byteSize",NEW.checksum,NEW.width,NEW.height,NEW."createdAt")
   IS DISTINCT FROM ROW(OLD.id,OLD."operationId",OLD."userId",OLD."checkoutId",OLD."amountDueCentavos",OLD."objectKey",OLD."mimeType",OLD."byteSize",OLD.checksum,OLD.width,OLD.height,OLD."createdAt")
   OR (OLD.state<>'PENDING' AND NEW.state<>OLD.state AND NOT(OLD.state='READY' AND retiring))
   OR (OLD."readyAt" IS NOT NULL AND NEW."readyAt" IS DISTINCT FROM OLD."readyAt" AND NOT retiring)
   OR (OLD."paymentId" IS NOT NULL AND NEW."paymentId" IS DISTINCT FROM OLD."paymentId")
   OR (NEW."cleanupNotBefore" IS DISTINCT FROM OLD."cleanupNotBefore" AND NOT(OLD."cleanupNotBefore" IS NULL AND retiring)) THEN
   RAISE EXCEPTION 'Receipt evidence is immutable' USING ERRCODE='23514';
  END IF;
 END IF;
 IF NEW."paymentId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.enrollment_payments p WHERE p.id=NEW."paymentId"
  AND p."checkoutId"=NEW."checkoutId" AND p."userId"=NEW."userId" AND p."amountSentCentavos"=NEW."amountDueCentavos") THEN
  RAISE EXCEPTION 'Receipt payment must match checkout' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_renewal_receipt_current(p_checkout UUID) RETURNS BOOLEAN
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE q public.renewal_checkout_context; current_state JSONB;
BEGIN
 SELECT * INTO q FROM public.renewal_checkout_context WHERE "checkoutId"=p_checkout AND "userId"=public.oak_current_user_id();
 IF q."checkoutId" IS NULL THEN RETURN false; END IF;
 current_state:=public.oak_renewal_state();
 RETURN coalesce(current_state->'currentPackage'->>'id'=q."predecessorId"::text
  AND (current_state->>'currentPackageVersion')::integer=q."currentPackageVersion"
  AND (current_state->>'progressVersion')::integer=q."progressVersion"
  AND (current_state->'eligibility'->>'eligible')::boolean AND NOT (current_state->>'hasPendingPayment')::boolean,false);
END $fn$;
CREATE FUNCTION public.oak_renewal_receipt_stage(p_mode TEXT,p_operation UUID,p_checkout UUID,p_meta JSONB) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); c public.enrollment_checkouts; image public.payment_receipts;
 checked TIMESTAMPTZ(3); fresh BOOLEAN:=false; changed BOOLEAN:=false; rid UUID; mime TEXT; bytes INTEGER; w INTEGER; h INTEGER; digest TEXT;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF p_mode IS NULL OR p_mode NOT IN('authorize','prepare','ready','status','cleanup','abort','cleaned') OR p_operation IS NULL OR p_checkout IS NULL THEN RAISE EXCEPTION 'Invalid intent' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||actor::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-receipt-operation:'||p_operation::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 checked:=clock_timestamp();
 SELECT * INTO c FROM public.enrollment_checkouts WHERE id=p_checkout AND "userId"=actor AND purpose='RENEWAL' FOR UPDATE;
 IF c.id IS NULL THEN RAISE EXCEPTION 'Own renewal checkout required' USING ERRCODE='42501'; END IF;
 SELECT * INTO image FROM public.payment_receipts WHERE "operationId"=p_operation FOR UPDATE;
 IF image.id IS NOT NULL AND (image."userId"<>actor OR image."checkoutId"<>p_checkout) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 IF p_mode IN('authorize','prepare','ready','status') THEN fresh:=public.oak_renewal_receipt_current(p_checkout); END IF;
 IF p_mode='authorize' THEN
  IF NOT fresh OR (image.id IS NOT NULL AND (image.state='FAILED' OR image."cleanupPending")) OR
   (image.id IS NULL AND (SELECT count(*) FROM public.payment_receipts WHERE "userId"=actor AND "createdAt">checked-INTERVAL '1 day')>=10) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  RETURN jsonb_build_object('outcome','OK');
 END IF;
 IF p_mode IN('prepare','ready') THEN
  IF NOT fresh THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  IF p_meta IS NULL OR jsonb_typeof(p_meta)<>'object' OR octet_length(p_meta::text)>1024 THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(p_meta))<>5 OR jsonb_typeof(p_meta->'mimeType') IS DISTINCT FROM 'string' OR jsonb_typeof(p_meta->'checksum') IS DISTINCT FROM 'string'
   OR jsonb_typeof(p_meta->'byteSize') IS DISTINCT FROM 'number' OR jsonb_typeof(p_meta->'width') IS DISTINCT FROM 'number' OR jsonb_typeof(p_meta->'height') IS DISTINCT FROM 'number' THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  BEGIN mime:=p_meta->>'mimeType';digest:=p_meta->>'checksum';bytes:=(p_meta->>'byteSize')::integer;w:=(p_meta->>'width')::integer;h:=(p_meta->>'height')::integer;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN RETURN jsonb_build_object('outcome','CONFLICT'); END;
  IF mime NOT IN('image/png','image/jpeg') OR digest!~'^[0-9a-f]{64}$' OR bytes NOT BETWEEN 5120 AND 5242880 OR w NOT BETWEEN 400 AND 8192 OR h NOT BETWEEN 400 AND 8192 OR w::bigint*h>16000000 THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  IF image.id IS NOT NULL AND (image."mimeType"<>mime OR image.checksum<>digest OR image."byteSize"<>bytes OR image.width<>w OR image.height<>h) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 END IF;
 IF p_mode='prepare' THEN
  IF image.id IS NULL THEN
   IF (SELECT count(*) FROM public.payment_receipts WHERE "userId"=actor AND "createdAt">checked-INTERVAL '1 day')>=10 THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
   rid:=gen_random_uuid();
   INSERT INTO public.payment_receipts(id,"operationId","userId","checkoutId","amountDueCentavos","objectKey","mimeType","byteSize",checksum,width,height,"createdAt")
    VALUES(rid,p_operation,actor,p_checkout,c."amountDueCentavos",actor::text||'/'||rid::text||CASE WHEN mime='image/png' THEN '.png' ELSE '.jpg' END,mime,bytes,digest,w,h,checked) RETURNING * INTO image;
  ELSIF image.state<>'READY' OR image."cleanupPending" THEN RETURN jsonb_build_object('outcome','CONFLICT');
  ELSE RETURN jsonb_build_object('outcome','READY','id',image.id,'key',image."objectKey"); END IF;
 ELSIF p_mode='ready' THEN
  IF image.id IS NULL OR image.state='FAILED' OR image."cleanupPending" OR (image.state='PENDING' AND image."createdAt"<checked-INTERVAL '1 minute') THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  IF image.state='PENDING' THEN UPDATE public.payment_receipts SET state='READY',"readyAt"=checked WHERE id=image.id RETURNING * INTO image;changed:=true; END IF;
 ELSIF p_mode IN('cleanup','abort','cleaned') THEN
  IF image.id IS NULL OR image."paymentId" IS NOT NULL OR (p_mode='abort' AND image.state='READY') THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  IF p_mode IN('cleanup','abort') THEN
   IF image.state<>'FAILED' OR image."cleanupNotBefore" IS NULL THEN
    UPDATE public.payment_receipts SET state='FAILED',"readyAt"=NULL,"cleanupPending"=true,"cleanupNotBefore"=coalesce("cleanupNotBefore",checked+INTERVAL '2 minutes') WHERE id=image.id RETURNING * INTO image;changed:=true;
   END IF;
  ELSIF image.state='FAILED' AND image."cleanupPending" AND image."cleanupNotBefore"<=checked THEN
   UPDATE public.payment_receipts SET "cleanupPending"=false WHERE id=image.id RETURNING * INTO image;
  END IF;
 ELSIF p_mode<>'status' THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 IF image.id IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 RETURN jsonb_build_object('outcome','OK','id',image.id,'key',image."objectKey",'state',image.state,'cleanupPending',image."cleanupPending",'usable',fresh AND image.state='READY' AND NOT image."cleanupPending",
  'mimeType',image."mimeType",'byteSize',image."byteSize",'checksum',image.checksum,'createdAt',to_char(image."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'changed',changed,'retryAfterSeconds',CASE WHEN image."cleanupPending" THEN greatest(0,ceil(extract(epoch FROM(image."cleanupNotBefore"-checked))))::integer ELSE 0 END);
END $fn$;
CREATE FUNCTION public.oak_renewal_receipt_view(p_receipt UUID,p_audience TEXT) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); audience TEXT; image public.payment_receipts;
BEGIN
 SELECT role::text INTO audience FROM public.users WHERE id=actor;
 IF p_audience IS NULL OR p_audience NOT IN('STUDENT','ADMIN') OR audience IS DISTINCT FROM p_audience THEN RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501'; END IF;
 SELECT r.* INTO image FROM public.payment_receipts r JOIN public.enrollment_checkouts c ON c.id=r."checkoutId" AND c."userId"=r."userId" AND c.purpose='RENEWAL'
 WHERE r.id=p_receipt AND (p_audience='ADMIN' OR r."userId"=actor);
 IF image.id IS NULL THEN RAISE EXCEPTION 'Receipt unavailable' USING ERRCODE='42501'; END IF;
 IF image.state<>'READY' OR image."cleanupPending" THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 RETURN jsonb_build_object('outcome','OK','key',image."objectKey",'mimeType',image."mimeType",'byteSize',image."byteSize",'checksum',image.checksum);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_renewal_receipt_current(UUID),public.oak_renewal_receipt_stage(TEXT,UUID,UUID,JSONB),public.oak_renewal_receipt_view(UUID,TEXT) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_renewal_receipt_stage(TEXT,UUID,UUID,JSONB),public.oak_renewal_receipt_view(UUID,TEXT) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE r TEXT; BEGIN FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_renewal_receipt_current(UUID),public.oak_renewal_receipt_stage(TEXT,UUID,UUID,JSONB),public.oak_renewal_receipt_view(UUID,TEXT) FROM %I',r); END IF;
END LOOP; END $acl$;
COMMIT;
