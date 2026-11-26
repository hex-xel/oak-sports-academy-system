-- T025: own versioned next-step preference, not a paid enrollment or belt decision.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
CREATE TABLE public.module_checklist_choices (
 "operationId" uuid PRIMARY KEY,
 "attemptId" uuid NOT NULL,
 "studentId" uuid NOT NULL,
 module smallint NOT NULL CHECK(module IN(1,2)),
 version integer NOT NULL CHECK(version>0),
 choice text NOT NULL CHECK(choice IN('proceed','repeat')),
 "recordedAt" timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
 UNIQUE("attemptId",version),
 FOREIGN KEY("attemptId","studentId",module) REFERENCES public.module_checklist_attempts(id,"studentId",module) ON DELETE RESTRICT
);
CREATE INDEX module_checklist_choice_owner ON public.module_checklist_choices("studentId","recordedAt" DESC,"operationId" DESC);
ALTER TABLE public.module_checklist_choices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.module_checklist_choices FROM PUBLIC,oak_runtime;
GRANT SELECT,INSERT ON public.module_checklist_choices TO oak_enrollment_owner;
CREATE POLICY checklist_choice_internal ON public.module_checklist_choices TO oak_enrollment_owner USING(true) WITH CHECK(true);
CREATE TRIGGER checklist_choice_immutable BEFORE UPDATE OR DELETE ON public.module_checklist_choices FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_history();
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;

CREATE FUNCTION public.oak_module_checklist_choice_read(p_attempt uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); assessment public.module_checklist_attempts; latest public.module_checklist_choices; allowed boolean:=false;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 SELECT * INTO assessment FROM public.module_checklist_attempts WHERE id=p_attempt AND "studentId"=actor;
 IF assessment.id IS NOT NULL AND assessment.module IN(1,2) THEN
  SELECT * INTO latest FROM public.module_checklist_choices WHERE "attemptId"=assessment.id AND "studentId"=actor ORDER BY version DESC LIMIT 1;
  allowed:=NOT EXISTS(SELECT 1 FROM public.module_checklist_attempts WHERE "studentId"=actor AND module=assessment.module AND attempt>assessment.attempt)
   AND NOT EXISTS(SELECT 1 FROM public.module_checklist_attempts WHERE "studentId"=actor AND ("recordedAt",id)>(assessment."recordedAt",assessment.id))
   AND EXISTS(SELECT 1 FROM public.module_progress WHERE "userId"=actor AND module=assessment.module AND state='COMPLETED');
 END IF;
 RETURN jsonb_build_object('studentId',actor,'attemptId',p_attempt,'canChoose',allowed AND coalesce(latest.version,0)<2147483647,
  'version',coalesce(latest.version,0),'choice',CASE WHEN latest."operationId" IS NOT NULL THEN jsonb_build_object(
   'studentId',actor,'attemptId',latest."attemptId",'operationId',latest."operationId",'choice',latest.choice,'version',latest.version,
   'recordedAt',to_char(latest."recordedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END);
END $fn$;

CREATE FUNCTION public.oak_module_checklist_choice(p_attempt uuid,p_operation uuid,p_version integer,p_choice text,p_confirmed boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); assessment public.module_checklist_attempts; prior public.module_checklist_choices;
 current_version integer; context jsonb; saved timestamptz(3); receipt jsonb; head text; payload text; digest text;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF p_attempt IS NULL OR p_operation IS NULL OR p_version IS NULL OR p_version NOT BETWEEN 0 AND 2147483646
  OR p_choice IS NULL OR p_choice NOT IN('proceed','repeat') OR p_confirmed IS DISTINCT FROM true THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||actor::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.checklist.choice:'||p_operation::text,0));
 PERFORM 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL FOR SHARE;
 IF NOT FOUND OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT * INTO prior FROM public.module_checklist_choices WHERE "operationId"=p_operation;
 IF FOUND THEN
  IF prior."studentId"<>actor OR prior."attemptId"<>p_attempt OR prior.version<>p_version+1 OR prior.choice<>p_choice THEN
   RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  RETURN jsonb_build_object('outcome','OK','receipt',jsonb_build_object('studentId',actor,'attemptId',prior."attemptId",'operationId',prior."operationId",
   'choice',prior.choice,'version',prior.version,'recordedAt',to_char(prior."recordedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
 END IF;
 SELECT * INTO assessment FROM public.module_checklist_attempts WHERE id=p_attempt AND "studentId"=actor;
 IF assessment.id IS NULL OR assessment.module NOT IN(1,2) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 context:=public.oak_module_checklist_choice_read(p_attempt);
 current_version:=(context->>'version')::integer;
 IF (context->>'canChoose')::boolean IS DISTINCT FROM true OR current_version<>p_version THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 saved:=clock_timestamp();
 INSERT INTO public.module_checklist_choices("operationId","attemptId","studentId",module,version,choice,"recordedAt")
 VALUES(p_operation,p_attempt,actor,assessment.module,p_version+1,p_choice,saved);
 payload:=encode(sha256(convert_to(jsonb_build_object('operationId',p_operation,'attemptId',p_attempt,'choice',p_choice,'version',p_version+1)::text,'UTF8')),'hex');
 head:=public.oak_audit_head();saved:=clock_timestamp();
 digest:=encode(sha256(convert_to(head||to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||actor::text
  ||'MODULE_NEXT_STEP_CHOSEN'||'ModuleChecklistChoice'||p_attempt::text||payload,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
 VALUES(gen_random_uuid(),saved,actor,'MODULE_NEXT_STEP_CHOSEN','ModuleChecklistChoice',p_attempt::text,payload,head,digest);
 SELECT jsonb_build_object('studentId',actor,'attemptId',p_attempt,'operationId',p_operation,'choice',p_choice,'version',p_version+1,
  'recordedAt',to_char("recordedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) INTO receipt FROM public.module_checklist_choices WHERE "operationId"=p_operation;
 RETURN jsonb_build_object('outcome','OK','receipt',receipt);
END $fn$;

CREATE FUNCTION public.oak_module_checklist_choice_operation(p_operation uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); receipt jsonb;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 SELECT jsonb_build_object('studentId',actor,'attemptId',"attemptId",'operationId',"operationId",'choice',choice,'version',version,
  'recordedAt',to_char("recordedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) INTO receipt
 FROM public.module_checklist_choices WHERE "operationId"=p_operation AND "studentId"=actor;
 RETURN receipt;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_checklist_choice_read(uuid),public.oak_module_checklist_choice(uuid,uuid,integer,text,boolean),public.oak_module_checklist_choice_operation(uuid) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_module_checklist_choice_read(uuid),public.oak_module_checklist_choice(uuid,uuid,integer,text,boolean),public.oak_module_checklist_choice_operation(uuid) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE r text; BEGIN
 FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON public.module_checklist_choices FROM %I',r);
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_checklist_choice_read(uuid),public.oak_module_checklist_choice(uuid,uuid,integer,text,boolean),public.oak_module_checklist_choice_operation(uuid) FROM %I',r);
 END LOOP;
END $acl$;
COMMIT;
