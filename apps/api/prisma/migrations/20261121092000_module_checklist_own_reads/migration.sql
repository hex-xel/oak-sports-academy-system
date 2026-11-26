-- T025: bounded own result/notification reads. No caller-selected Student.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_checklist_own(p_cursor uuid,p_limit integer,p_attempt uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); anchor public.module_checklist_attempts;
 items jsonb; next_cursor uuid; retrieved_at timestamptz(3):=statement_timestamp();
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501';
 END IF;
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR (p_attempt IS NOT NULL AND p_cursor IS NOT NULL) THEN
  RAISE EXCEPTION 'Invalid result query' USING ERRCODE='22023';
 END IF;
 IF p_cursor IS NOT NULL THEN
  SELECT a.* INTO anchor FROM public.module_checklist_attempts a JOIN public.module_checklist_notifications n ON n."attemptId"=a.id AND n."studentId"=a."studentId" AND n.module=a.module
   WHERE a.id=p_cursor AND a."studentId"=actor;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid result cursor' USING ERRCODE='22023'; END IF;
 END IF;
 SELECT coalesce(jsonb_agg(item ORDER BY recorded_at DESC,id DESC),'[]'::jsonb) INTO items FROM (
  SELECT a.id,a."recordedAt" AS recorded_at,jsonb_build_object('id',a.id,'module',a.module,'attempt',a.attempt,
   'checklistVersion',a."checklistVersion",'checklist',a."checklistSnapshot",'demonstratedCriterionIds',a."demonstratedCriterionIds",
   'result',a.result,'remarks',a.remarks,'recordedAt',to_char(a."recordedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS item
  FROM public.module_checklist_attempts a JOIN public.module_checklist_notifications n ON n."attemptId"=a.id AND n."studentId"=a."studentId" AND n.module=a.module
  WHERE a."studentId"=actor AND (p_attempt IS NULL OR a.id=p_attempt)
   AND (p_cursor IS NULL OR (a."recordedAt",a.id)<(anchor."recordedAt",anchor.id))
  ORDER BY a."recordedAt" DESC,a.id DESC LIMIT p_limit+1
 ) page;
 IF jsonb_array_length(items)>p_limit THEN
  next_cursor:=(items->(p_limit-1)->>'id')::uuid;
  items:=items-(jsonb_array_length(items)-1);
 END IF;
 RETURN jsonb_build_object('studentId',actor,'retrievedAt',to_char(retrieved_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'items',items,'nextCursor',next_cursor);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_checklist_own(uuid,integer,uuid) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_module_checklist_own(uuid,integer,uuid) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE r text; BEGIN
 FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_checklist_own(uuid,integer,uuid) FROM %I',r);
 END LOOP;
END $acl$;
COMMIT;
