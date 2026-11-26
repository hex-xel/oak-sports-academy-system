-- T018 foundation: classify the current confirmed paid source, not the latest quote.
-- Existing scheduling writers remain unchanged until explicit session module identity is added.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_schedule_paid_module(p_student UUID) RETURNS INTEGER
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE result INTEGER;
BEGIN
 SELECT CASE
   WHEN c.purpose='FIRST' AND c."offerCode"='MODULE_1_GROUP' THEN 1
   WHEN c.purpose='RENEWAL' AND c."offerCode"='MODULE_1_GROUP_RENEWAL' AND context.module=1 THEN 1
   WHEN c.purpose='RENEWAL' AND c."offerCode"='MODULE_2_GROUP_RENEWAL' AND context.module=2 THEN 2
   ELSE NULL END INTO result
 FROM public.oak_schedule_paid_source(p_student) source
 JOIN public.enrollment_checkouts c ON c.id=source.checkout_id AND c."userId"=p_student
 LEFT JOIN public.renewal_checkout_context context ON context."checkoutId"=c.id AND context."userId"=p_student
 WHERE source."studentType"='NEW_WHITE_BELT' AND c."studentType"='NEW_WHITE_BELT';
 RETURN result;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_schedule_paid_module(UUID) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_schedule_paid_module(UUID) TO oak_scheduling_owner;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_schedule_paid_module(UUID) FROM %I',r);
  END IF;
 END LOOP;
END $acl$;
COMMIT;
