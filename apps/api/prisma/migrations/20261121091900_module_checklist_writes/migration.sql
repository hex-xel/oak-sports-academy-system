-- T025 Modules 1/2 recording only; Module 3 keeps its existing appointment flow
-- until a separately reviewed appointment-to-checklist binding is implemented.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT SELECT,INSERT ON public.module_checklist_attempts,public.module_checklist_attendance,public.module_checklist_notifications TO oak_enrollment_owner;
CREATE POLICY checklist_internal ON public.module_checklist_attempts TO oak_enrollment_owner USING(true) WITH CHECK(true);
CREATE POLICY checklist_evidence_internal ON public.module_checklist_attendance TO oak_enrollment_owner USING(true) WITH CHECK(true);
CREATE POLICY checklist_notification_internal ON public.module_checklist_notifications TO oak_enrollment_owner USING(true) WITH CHECK(true);
GRANT SELECT ON public.module_checklist_attendance TO oak_attendance_owner;
CREATE POLICY checklist_evidence_read ON public.module_checklist_attendance FOR SELECT TO oak_attendance_owner USING(true);
CREATE TRIGGER checklist_attempt_immutable BEFORE UPDATE OR DELETE ON public.module_checklist_attempts FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_history();
CREATE TRIGGER checklist_evidence_immutable BEFORE UPDATE OR DELETE ON public.module_checklist_attendance FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_history();
CREATE TRIGGER checklist_notification_immutable BEFORE UPDATE OR DELETE ON public.module_checklist_notifications FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_history();

GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;
CREATE FUNCTION public.oak_module_checklist_evidence(p_student uuid,p_module integer) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT coalesce(jsonb_agg(to_jsonb(source) ORDER BY source."startsAt",source."assignmentId"),'[]'::jsonb)
 FROM (
  SELECT a."assignmentId",a."studentId",a."sessionId",a."entitlementId",a.version AS "attendanceVersion",s."startsAt"
  FROM public.attendance_records a
  JOIN public.session_assignments x ON x.id=a."assignmentId" AND x."studentId"=a."studentId" AND x."sessionId"=a."sessionId" AND x."entitlementId"=a."entitlementId"
  JOIN public.group_training_sessions s ON s.id=a."sessionId"
  JOIN public.package_entitlements g ON g.id=a."entitlementId" AND g."userId"=a."studentId"
  JOIN public.student_enrollments e ON e.id=g."enrollmentId" AND e."userId"=a."studentId"
  JOIN public.enrollment_payments pay ON pay.id=e."paymentId" AND pay."userId"=e."userId" AND pay.status='CONFIRMED'
  WHERE a."studentId"=p_student AND p_module IN(1,2) AND s.module=p_module AND s."studentType"='NEW_WHITE_BELT'
   AND a.mark='PRESENT' AND a.version>0 AND a.debit=1 AND x.state='ACTIVE' AND x."publishedAt" IS NOT NULL
   AND s.state='PUBLISHED' AND s."publishedAt" IS NOT NULL AND s."startsAt"<=clock_timestamp()
   AND s."startsAt">=g."startsAt" AND s."endsAt"<=g."endsAt"
   AND NOT EXISTS(SELECT 1 FROM public.module_checklist_attendance used WHERE used."assignmentId"=a."assignmentId")
  ORDER BY s."startsAt",a."assignmentId" LIMIT 10
 ) source
$fn$;
REVOKE ALL ON FUNCTION public.oak_module_checklist_evidence(uuid,integer) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_module_checklist_evidence(uuid,integer) TO oak_enrollment_owner;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;

GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_checklist_record(p_student uuid,p_operation uuid,p_version integer,p_module integer,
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
 audit_payload:=encode(sha256(convert_to(jsonb_build_object('attemptId',saved_id)::text,'UTF8')),'hex');
 audit_head:=public.oak_audit_head(); audited_at:=clock_timestamp();
 audit_hash:=encode(sha256(convert_to(audit_head||to_char(audited_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  ||actor::text||'MODULE_CHECKLIST_RECORDED'||'ModuleChecklist'||p_student::text||audit_payload,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
 VALUES(gen_random_uuid(),audited_at,actor,'MODULE_CHECKLIST_RECORDED','ModuleChecklist',p_student::text,audit_payload,audit_head,audit_hash);
 RETURN jsonb_build_object('outcome','OK','attemptId',saved_id,'attempt',p_version+1,'replayed',false);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_checklist_record(uuid,uuid,integer,integer,text,text[],text,text,boolean) FROM PUBLIC,oak_runtime;
-- The API route remains closed until receipt validation and own-result reads exist.
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE r text; BEGIN
 FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_checklist_evidence(uuid,integer),public.oak_module_checklist_record(uuid,uuid,integer,integer,text,text[],text,text,boolean) FROM %I',r);
 END LOOP;
END $acl$;
COMMIT;
