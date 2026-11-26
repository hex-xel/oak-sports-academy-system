-- T025: either explicit outcome completes the assessed stage. Paid renewal and
-- belt decisions remain separate; existing completed history is never backfilled.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_checklist_complete(p_attempt uuid) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE assessment public.module_checklist_attempts; progress public.module_progress; enrollment uuid; saved jsonb;
BEGIN
 SELECT * INTO assessment FROM public.module_checklist_attempts WHERE id=p_attempt;
 IF assessment.id IS NULL OR assessment.module NOT IN(1,2) OR assessment."actorId" IS DISTINCT FROM public.oak_current_user_id()
  OR NOT EXISTS(SELECT 1 FROM public.users WHERE id=assessment."actorId" AND role='ADMIN') THEN
  RAISE EXCEPTION 'Admin assessment required' USING ERRCODE='42501';
 END IF;
 IF (SELECT count(*) FROM public.module_checklist_attendance WHERE "attemptId"=assessment.id
  AND "studentId"=assessment."studentId" AND module=assessment.module)<>10 THEN
  RAISE EXCEPTION 'Assessment evidence required' USING ERRCODE='23514';
 END IF;
 SELECT e.id INTO enrollment FROM public.student_enrollments e JOIN public.registration_applications a
  ON a.id=e."applicationId" AND a."userId"=e."userId"
  WHERE e."userId"=assessment."studentId" AND a."studentType"='NEW_WHITE_BELT';
 IF enrollment IS NULL THEN RAISE EXCEPTION 'Assessment enrollment required' USING ERRCODE='23514'; END IF;
 SELECT * INTO progress FROM public.module_progress WHERE "enrollmentId"=enrollment AND "userId"=assessment."studentId" AND module=assessment.module FOR UPDATE;
 -- A repeat assessment does not reset a previously completed stage or generate
 -- a second completion revision. Its own checklist remains immutable history.
 IF progress.state='COMPLETED' THEN RETURN; END IF;
 saved:=public.oak_module_change(assessment."studentId",assessment.module::integer,'COMPLETE',assessment."operationId",
  coalesce(progress.version,1),'Module checklist evaluation recorded: '||assessment.result||'.',true);
 IF saved->>'outcome' IS DISTINCT FROM 'OK' THEN
  RAISE EXCEPTION 'Assessment progression changed' USING ERRCODE='23514';
 END IF;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_checklist_complete(uuid) FROM PUBLIC,oak_runtime;

-- The current writer is appended here with the same original receipt contract,
-- ordered Student locks and an atomic call to the private completion helper.

CREATE OR REPLACE FUNCTION public.oak_module_checklist_record(p_student uuid,p_operation uuid,p_version integer,p_module integer,
 p_checklist_version text,p_demonstrated text[],p_result text,p_remarks text,p_confirmed boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); previous public.module_checklist_attempts; evidence jsonb;
 curriculum jsonb; demonstrated jsonb; request_hash text; saved_id uuid:=gen_random_uuid(); saved_at timestamptz(3); current_version integer;
 audit_head text; audit_payload text; audit_hash text; audited_at timestamptz(3);
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_student IS NULL OR p_operation IS NULL OR p_version IS NULL OR p_version NOT BETWEEN 0 AND 2147483646
  OR p_module IS NULL OR p_module NOT IN(1,2) OR p_checklist_version IS DISTINCT FROM '2026-11-21-v1'
  OR p_demonstrated IS NULL OR cardinality(p_demonstrated)>9 OR p_result IS NULL OR p_result NOT IN('Passed','Needs improvement')
  OR p_confirmed IS DISTINCT FROM true OR (p_remarks IS NOT NULL AND (p_remarks<>btrim(p_remarks) OR char_length(p_remarks) NOT BETWEEN 1 AND 1000)) THEN
  RETURN jsonb_build_object('outcome','INVALID');
 END IF;
 curriculum:=CASE p_module WHEN 1 THEN '[{"id":"introduction","label":"Introduction to Taekwondo"},{"id":"meaning","label":"Meaning of Taekwondo"},{"id":"coach","label":"Introduction of coach"},{"id":"team","label":"Name of team"},{"id":"punches","label":"Basic punches"},{"id":"blockings","label":"Basic blockings"},{"id":"stances","label":"Basic stances"},{"id":"kicking","label":"Basic kicking exercises"},{"id":"conditioning","label":"Plyometric activities for strength and conditioning"}]'::jsonb
 ELSE '[{"id":"commands","label":"Basic commands"},{"id":"movement","label":"Basic movement exercises / combinations of stances"},{"id":"introduction","label":"Introduction to Taekwondo"},{"id":"punches","label":"Basic punches"},{"id":"blockings","label":"Basic blockings"},{"id":"stances","label":"Basic stances"},{"id":"tenets","label":"Introduction to the tenets of Taekwondo"}]'::jsonb END;
 IF (SELECT count(DISTINCT item) FROM unnest(p_demonstrated) item)<>cardinality(p_demonstrated)
  OR EXISTS(SELECT 1 FROM unnest(p_demonstrated) item WHERE item IS NULL OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(curriculum) criterion WHERE criterion->>'id'=item)) THEN
  RETURN jsonb_build_object('outcome','INVALID');
 END IF;
 SELECT coalesce(jsonb_agg(item ORDER BY item),'[]'::jsonb) INTO demonstrated FROM unnest(p_demonstrated) item;
 request_hash:=encode(sha256(convert_to(jsonb_build_object('actor',actor,'student',p_student,'version',p_version,'module',p_module,
  'checklistVersion',p_checklist_version,'demonstrated',demonstrated,'result',p_result,'remarks',p_remarks)::text,'UTF8')),'hex');
 -- Attendance and scheduling writers take academy first, then Student. Holding
 -- this lock freezes current attendance while its assessed version is copied.
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||p_student::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.enrollment:'||p_student::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.checklist.operation:'||p_operation::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 PERFORM 1 FROM public.users WHERE id=actor AND role='ADMIN' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 SELECT * INTO previous FROM public.module_checklist_attempts WHERE "operationId"=p_operation;
 IF FOUND THEN
  IF previous."actorId"<>actor OR previous."requestHash"<>request_hash THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  RETURN jsonb_build_object('outcome','OK','attemptId',previous.id,'attempt',previous.attempt,'replayed',true);
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users u JOIN public.student_enrollments e ON e."userId"=u.id
  JOIN public.registration_applications a ON a.id=e."applicationId" AND a."userId"=u.id
  WHERE u.id=p_student AND u.role='STUDENT' AND u.status='ACTIVE' AND u."emailVerifiedAt" IS NOT NULL
   AND a."studentType"='NEW_WHITE_BELT' AND a.stage='SUBMITTED' AND a.status IN('APPROVED','ENROLLED')) THEN
  RETURN jsonb_build_object('outcome','CONFLICT');
 END IF;
 SELECT coalesce(max(attempt),0) INTO current_version FROM public.module_checklist_attempts WHERE "studentId"=p_student AND module=p_module;
 IF current_version<>p_version THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 evidence:=public.oak_module_checklist_evidence(p_student,p_module);
 IF jsonb_array_length(evidence)<>10 THEN RETURN jsonb_build_object('outcome','NOT_READY'); END IF;
 saved_at:=clock_timestamp();
 INSERT INTO public.module_checklist_attempts(id,"studentId","actorId",module,attempt,"operationId","requestHash","checklistVersion","checklistSnapshot","demonstratedCriterionIds",result,remarks,"recordedAt")
 VALUES(saved_id,p_student,actor,p_module,p_version+1,p_operation,request_hash,p_checklist_version,curriculum,demonstrated,p_result,p_remarks,saved_at);
 INSERT INTO public.module_checklist_attendance("attemptId","studentId",module,"assignmentId","sessionId","entitlementId","attendanceVersion")
 SELECT saved_id,p_student,p_module,(item->>'assignmentId')::uuid,(item->>'sessionId')::uuid,(item->>'entitlementId')::uuid,(item->>'attendanceVersion')::integer
 FROM jsonb_array_elements(evidence) item;
 INSERT INTO public.module_checklist_notifications("attemptId","studentId",module,"createdAt") VALUES(saved_id,p_student,p_module,saved_at);
 PERFORM public.oak_module_checklist_complete(saved_id);
 audit_payload:=encode(sha256(convert_to(jsonb_build_object('attemptId',saved_id)::text,'UTF8')),'hex');
 audit_head:=public.oak_audit_head(); audited_at:=clock_timestamp();
 audit_hash:=encode(sha256(convert_to(audit_head||to_char(audited_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  ||actor::text||'MODULE_CHECKLIST_RECORDED'||'ModuleChecklist'||p_student::text||audit_payload,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
 VALUES(gen_random_uuid(),audited_at,actor,'MODULE_CHECKLIST_RECORDED','ModuleChecklist',p_student::text,audit_payload,audit_head,audit_hash);
 RETURN jsonb_build_object('outcome','OK','attemptId',saved_id,'attempt',p_version+1,'replayed',false);
END $fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE r text; BEGIN
 FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_checklist_complete(uuid) FROM %I',r);
 END LOOP;
END $acl$;
COMMIT;