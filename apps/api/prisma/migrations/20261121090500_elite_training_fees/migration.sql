-- T017: expose existing Elite rows to the same Admin-only audited fee editor.
-- No default Elite rows or rollout enablement; preserve configured fees and original ACLs.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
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
 INSERT INTO public.training_offers(id,code,purpose,"studentType","amountDueCentavos","includesUniform",enabled,"updatedAt") VALUES
 ('00700000-0000-4000-8000-000000000001','MODULE_1_GROUP_RENEWAL','RENEWAL','NEW_WHITE_BELT',399900,false,true,now()),
 ('00700000-0000-4000-8000-000000000002','MODULE_2_GROUP_RENEWAL','RENEWAL','NEW_WHITE_BELT',399900,false,true,now()),
 ('00700000-0000-4000-8000-000000000003','EXPERIENCED_GROUP_RENEWAL','RENEWAL','EXPERIENCED',399900,false,true,now())
 ON CONFLICT(code) DO NOTHING;
 RETURN QUERY SELECT o.* FROM public.training_offers o WHERE ((o.purpose='FIRST' AND o.code IN('MODULE_1_GROUP','EXPERIENCED_GROUP_UNIFORM','EXPERIENCED_GROUP_NO_UNIFORM','EXPERIENCED_ELITE_UNIFORM','EXPERIENCED_ELITE_NO_UNIFORM')) OR (o.purpose='RENEWAL' AND o.code IN('MODULE_1_GROUP_RENEWAL','MODULE_2_GROUP_RENEWAL','EXPERIENCED_GROUP_RENEWAL','EXPERIENCED_ELITE_RENEWAL') AND NOT o."includesUniform"))
  ORDER BY CASE o.code WHEN 'MODULE_1_GROUP' THEN 1 WHEN 'EXPERIENCED_GROUP_UNIFORM' THEN 2 WHEN 'EXPERIENCED_GROUP_NO_UNIFORM' THEN 3 WHEN 'MODULE_1_GROUP_RENEWAL' THEN 4 WHEN 'MODULE_2_GROUP_RENEWAL' THEN 5 WHEN 'EXPERIENCED_GROUP_RENEWAL' THEN 6 WHEN 'EXPERIENCED_ELITE_UNIFORM' THEN 7 WHEN 'EXPERIENCED_ELITE_NO_UNIFORM' THEN 8 ELSE 9 END;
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
 SELECT o.* INTO offer FROM public.training_offers o WHERE o.id=p_offer AND ((o.purpose='FIRST' AND o.code IN('MODULE_1_GROUP','EXPERIENCED_GROUP_UNIFORM','EXPERIENCED_GROUP_NO_UNIFORM','EXPERIENCED_ELITE_UNIFORM','EXPERIENCED_ELITE_NO_UNIFORM')) OR (o.purpose='RENEWAL' AND o.code IN('MODULE_1_GROUP_RENEWAL','MODULE_2_GROUP_RENEWAL','EXPERIENCED_GROUP_RENEWAL','EXPERIENCED_ELITE_RENEWAL') AND NOT o."includesUniform")) FOR UPDATE;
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

RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
