-- T019: Admin fee-only revisions; existing checkout/grant snapshots never change.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
CREATE FUNCTION public.oak_training_offers() RETURNS SETOF public.training_offers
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
 RETURN QUERY SELECT o.* FROM public.training_offers o WHERE o.code IN('MODULE_1_GROUP','EXPERIENCED_GROUP_UNIFORM','EXPERIENCED_GROUP_NO_UNIFORM')
  ORDER BY CASE o.code WHEN 'MODULE_1_GROUP' THEN 1 WHEN 'EXPERIENCED_GROUP_UNIFORM' THEN 2 ELSE 3 END;
END $fn$;
CREATE FUNCTION public.oak_training_fee(p_offer UUID,p_version INTEGER,p_amount INTEGER,p_confirmed BOOLEAN)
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
 SELECT o.* INTO offer FROM public.training_offers o WHERE o.id=p_offer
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
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
DO $secure$
DECLARE f RECORD; platform_role TEXT;
BEGIN
 FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='public' AND p.proname IN('oak_training_offers','oak_training_fee') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,oak_runtime',f.signature);
  FOREACH platform_role IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=platform_role) THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f.signature,platform_role); END IF;
  END LOOP;
  EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO oak_runtime',f.signature);
  EXECUTE format('ALTER FUNCTION %s OWNER TO oak_enrollment_owner',f.signature);
 END LOOP;
END $secure$;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
