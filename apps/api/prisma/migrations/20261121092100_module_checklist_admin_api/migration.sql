-- T025: expose the independently Admin-authorized writer and read-only receipt recovery.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT EXECUTE ON FUNCTION public.oak_module_checklist_record(uuid,uuid,integer,integer,text,text[],text,text,boolean) TO oak_runtime;
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_checklist_operation(p_operation uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); receipt jsonb;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 SELECT jsonb_build_object('operationId',a."operationId",'studentId',a."studentId",'module',a.module,'attemptId',a.id,'attempt',a.attempt)
 INTO receipt FROM public.module_checklist_attempts a WHERE a."operationId"=p_operation AND a."actorId"=actor;
 RETURN receipt;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_checklist_operation(uuid) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_module_checklist_operation(uuid) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE r text; BEGIN
 FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_checklist_operation(uuid),public.oak_module_checklist_record(uuid,uuid,integer,integer,text,text[],text,text,boolean) FROM %I',r);
 END LOOP;
END $acl$;
COMMIT;
