-- T017: lazy defaults preserve configured prices, versions and disabled availability.
-- Only existing authorized catalog paths call this private invoker helper.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_elite_offer_defaults() RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 INSERT INTO public.training_offers(id,code,purpose,"studentType","amountDueCentavos","includesUniform","classMinutes",enabled,"updatedAt") VALUES
 ('01500000-0000-4000-8000-000000000001','EXPERIENCED_ELITE_UNIFORM','FIRST','EXPERIENCED',600000,true,60,true,now()),
 ('01500000-0000-4000-8000-000000000002','EXPERIENCED_ELITE_NO_UNIFORM','FIRST','EXPERIENCED',399900,false,60,true,now()),
 ('01500000-0000-4000-8000-000000000003','EXPERIENCED_ELITE_RENEWAL','RENEWAL','EXPERIENCED',399900,false,60,true,now())
 ON CONFLICT(code) DO NOTHING;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_elite_offer_defaults() FROM PUBLIC;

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
 PERFORM public.oak_elite_offer_defaults();
 RETURN QUERY SELECT o.* FROM public.training_offers o WHERE ((o.purpose='FIRST' AND o.code IN('MODULE_1_GROUP','EXPERIENCED_GROUP_UNIFORM','EXPERIENCED_GROUP_NO_UNIFORM','EXPERIENCED_ELITE_UNIFORM','EXPERIENCED_ELITE_NO_UNIFORM')) OR (o.purpose='RENEWAL' AND o.code IN('MODULE_1_GROUP_RENEWAL','MODULE_2_GROUP_RENEWAL','EXPERIENCED_GROUP_RENEWAL','EXPERIENCED_ELITE_RENEWAL') AND NOT o."includesUniform"))
  ORDER BY CASE o.code WHEN 'MODULE_1_GROUP' THEN 1 WHEN 'EXPERIENCED_GROUP_UNIFORM' THEN 2 WHEN 'EXPERIENCED_GROUP_NO_UNIFORM' THEN 3 WHEN 'MODULE_1_GROUP_RENEWAL' THEN 4 WHEN 'MODULE_2_GROUP_RENEWAL' THEN 5 WHEN 'EXPERIENCED_GROUP_RENEWAL' THEN 6 WHEN 'EXPERIENCED_ELITE_UNIFORM' THEN 7 WHEN 'EXPERIENCED_ELITE_NO_UNIFORM' THEN 8 ELSE 9 END;
END $fn$;

CREATE OR REPLACE FUNCTION public.oak_enrollment_offers() RETURNS SETOF public.training_offers
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app public.registration_applications;
BEGIN
 app:=public.oak_enrollment_student();
 PERFORM public.oak_elite_offer_defaults();
 INSERT INTO public.training_offers(id,code,"studentType","amountDueCentavos","includesUniform","updatedAt") VALUES
 ('00400000-0000-4000-8000-000000000001','MODULE_1_GROUP','NEW_WHITE_BELT',649900,true,now()),
 ('00400000-0000-4000-8000-000000000002','EXPERIENCED_GROUP_UNIFORM','EXPERIENCED',550000,true,now()),
 ('00400000-0000-4000-8000-000000000003','EXPERIENCED_GROUP_NO_UNIFORM','EXPERIENCED',399900,false,now())
 ON CONFLICT(code) DO NOTHING;
 RETURN QUERY SELECT o.* FROM public.training_offers o WHERE o.purpose='FIRST' AND o.enabled AND o."studentType"=app."studentType" ORDER BY o.code;
END $fn$;

CREATE OR REPLACE FUNCTION public.oak_renewal_offer_defaults() RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 PERFORM public.oak_elite_offer_defaults();
 INSERT INTO public.training_offers(id,code,purpose,"studentType","amountDueCentavos","includesUniform",enabled,"updatedAt") VALUES
 ('00700000-0000-4000-8000-000000000001','MODULE_1_GROUP_RENEWAL','RENEWAL','NEW_WHITE_BELT',399900,false,true,now()),
 ('00700000-0000-4000-8000-000000000002','MODULE_2_GROUP_RENEWAL','RENEWAL','NEW_WHITE_BELT',399900,false,true,now()),
 ('00700000-0000-4000-8000-000000000003','EXPERIENCED_GROUP_RENEWAL','RENEWAL','EXPERIENCED',399900,false,true,now())
 ON CONFLICT(code) DO NOTHING;
END $fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
