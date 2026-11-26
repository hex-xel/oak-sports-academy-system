-- T025: read-only editor hints and bounded private result history. Saving still
-- rechecks current attendance under its write lock; hints grant no authority.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_checklist_admin(p_student uuid,p_cursor uuid,p_limit integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); eligible boolean; modules jsonb:='[]'; items jsonb;
 anchor public.module_checklist_attempts; n integer; revision integer; qualifying integer; next_cursor uuid;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_student IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN RAISE EXCEPTION 'Invalid result query' USING ERRCODE='22023'; END IF;
 eligible:=EXISTS(SELECT 1 FROM public.users u JOIN public.student_enrollments e ON e."userId"=u.id
  JOIN public.registration_applications a ON a.id=e."applicationId" AND a."userId"=u.id
  WHERE u.id=p_student AND u.role='STUDENT' AND u.status='ACTIVE' AND u."emailVerifiedAt" IS NOT NULL
   AND a."studentType"='NEW_WHITE_BELT' AND a.stage='SUBMITTED' AND a.status IN('APPROVED','ENROLLED'));
 FOR n IN 1..2 LOOP
  SELECT coalesce(max(a.attempt),0) INTO revision FROM public.module_checklist_attempts a WHERE a."studentId"=p_student AND a.module=n;
  qualifying:=CASE WHEN eligible THEN jsonb_array_length(public.oak_module_checklist_evidence(p_student,n)) ELSE 0 END;
  modules:=modules||jsonb_build_array(jsonb_build_object('module',n,'version',revision,'qualifyingPresentSessions',qualifying,
   'canRecord',eligible AND qualifying=10 AND revision<2147483647));
 END LOOP;
 IF p_cursor IS NOT NULL THEN
  SELECT * INTO anchor FROM public.module_checklist_attempts WHERE id=p_cursor AND "studentId"=p_student;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid result cursor' USING ERRCODE='22023'; END IF;
 END IF;
 SELECT coalesce(jsonb_agg(item ORDER BY recorded_at DESC,id DESC),'[]'::jsonb) INTO items FROM (
  SELECT a.id,a."recordedAt" AS recorded_at,jsonb_build_object('id',a.id,'module',a.module,'attempt',a.attempt,
   'checklistVersion',a."checklistVersion",'checklist',a."checklistSnapshot",'demonstratedCriterionIds',a."demonstratedCriterionIds",
   'result',a.result,'remarks',a.remarks,'recordedAt',to_char(a."recordedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS item
  FROM public.module_checklist_attempts a WHERE a."studentId"=p_student
   AND (p_cursor IS NULL OR (a."recordedAt",a.id)<(anchor."recordedAt",anchor.id))
  ORDER BY a."recordedAt" DESC,a.id DESC LIMIT p_limit+1
 ) page;
 IF jsonb_array_length(items)>p_limit THEN next_cursor:=(items->(p_limit-1)->>'id')::uuid; items:=items-(jsonb_array_length(items)-1); END IF;
 RETURN jsonb_build_object('studentId',p_student,'retrievedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'eligibleStudent',eligible,'modules',modules,'items',items,'nextCursor',next_cursor);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_checklist_admin(uuid,uuid,integer) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_module_checklist_admin(uuid,uuid,integer) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE r text; BEGIN
 FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_checklist_admin(uuid,uuid,integer) FROM %I',r);
 END LOOP;
END $acl$;
COMMIT;
