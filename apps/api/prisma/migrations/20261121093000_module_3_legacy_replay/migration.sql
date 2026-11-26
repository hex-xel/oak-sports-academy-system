-- New results require appointment-bound checklists. Preserve legacy operation replay and explicit promotion.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
REVOKE EXECUTE ON FUNCTION public.oak_module_3_write(uuid,uuid,integer,text,uuid,boolean) FROM oak_runtime;
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_3_legacy_decision(p_student uuid,p_operation uuid,p_version integer,p_result text,p_evaluation uuid,p_confirmed boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); original public.module_3_evaluations;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
 IF p_student IS NULL OR p_operation IS NULL OR p_version IS NULL OR p_version<0 OR p_confirmed IS DISTINCT FROM true THEN RETURN NULL; END IF;
 IF p_evaluation IS NOT NULL THEN
  IF p_result IS NOT NULL THEN RETURN NULL; END IF;
  RETURN public.oak_module_3_write(p_student,p_operation,p_version,NULL,p_evaluation,true);
 END IF;
 -- This branch is read-only and matches all historical intent fields. A result
 -- from the checklist route cannot be replayed as a weaker binary-only intent.
 SELECT * INTO original FROM public.module_3_evaluations
 WHERE "operationId"=p_operation AND "actorId"=actor AND "userId"=p_student
  AND attempt-1=p_version AND result=p_result;
 IF NOT FOUND OR EXISTS(SELECT 1 FROM public.module_checklist_appointments WHERE "evaluationId"=original.id) THEN RETURN NULL; END IF;
 RETURN original.id;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_3_legacy_decision(uuid,uuid,integer,text,uuid,boolean) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_module_3_legacy_decision(uuid,uuid,integer,text,uuid,boolean) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE principal text; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_3_legacy_decision(uuid,uuid,integer,text,uuid,boolean) FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
