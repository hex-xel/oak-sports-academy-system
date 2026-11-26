BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE OR REPLACE FUNCTION public.oak_module_3_schedule_candidates(p_after UUID,p_limit INTEGER)
RETURNS TABLE("applicationId" UUID,"studentId" UUID,"studentName" TEXT,"reviewedAt" TIMESTAMPTZ)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=public.oak_current_user_id() AND role='ADMIN') THEN
  RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 51 THEN RAISE EXCEPTION 'Invalid limit' USING ERRCODE='22023'; END IF;
 IF p_after IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.belt_evaluation_applications WHERE id=p_after AND reviewed_at IS NOT NULL) THEN
  RAISE EXCEPTION 'Invalid cursor' USING ERRCODE='22023'; END IF;
 RETURN QUERY SELECT b.id,b.student_id,
  coalesce(nullif(btrim(concat_ws(' ',p."firstName",p.surname)),''),u."displayName")::text,b.reviewed_at
 FROM public.belt_evaluation_applications b JOIN public.student_enrollments e ON e.id=b.enrollment_id AND e."userId"=b.student_id
 JOIN public.registration_applications a ON a.id=e."applicationId" AND a."currentUserId"=b.student_id
 JOIN public.users u ON u.id=b.student_id
 LEFT JOIN public.student_profiles p ON p."applicationId"=a.id
 WHERE b.reviewed_at IS NOT NULL AND u.role='STUDENT' AND u.status='ACTIVE' AND u."emailVerifiedAt" IS NOT NULL
  AND a.stage='SUBMITTED' AND a.status='ENROLLED' AND a."studentType"='NEW_WHITE_BELT'
   AND b.submitted_at>coalesce((SELECT max(v."recordedAt") FROM public.module_3_evaluations v WHERE v."userId"=b.student_id),'-infinity'::timestamptz) AND coalesce((public.oak_module_3_read(b.student_id)->>'eligible')::boolean,false)
  AND (p_after IS NULL OR b.id>p_after)
  AND NOT EXISTS(SELECT 1 FROM public.belt_evaluation_applications newer
   WHERE newer.student_id=b.student_id AND (newer.submitted_at,newer.id)>(b.submitted_at,b.id))
 ORDER BY b.id LIMIT p_limit;
END $fn$;
CREATE OR REPLACE FUNCTION public.oak_module_3_schedule_member(p_application UUID,p_start TIMESTAMPTZ,p_band UUID)
RETURNS TABLE("applicationId" UUID,"studentId" UUID,"enrollmentId" UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=public.oak_current_user_id() AND role='ADMIN') THEN
  RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
 RETURN QUERY SELECT b.id,b.student_id,b.enrollment_id
 FROM public.belt_evaluation_applications b JOIN public.student_enrollments e ON e.id=b.enrollment_id AND e."userId"=b.student_id
 JOIN public.registration_applications a ON a.id=e."applicationId" AND a."currentUserId"=b.student_id
 JOIN public.users u ON u.id=b.student_id JOIN public.student_profiles p ON p."applicationId"=a.id
 JOIN public.scheduling_age_bands band ON band.id=p_band
 WHERE b.id=p_application AND b.reviewed_at IS NOT NULL AND u.role='STUDENT' AND u.status='ACTIVE' AND u."emailVerifiedAt" IS NOT NULL
 AND a.stage='SUBMITTED' AND a.status='ENROLLED' AND a."studentType"='NEW_WHITE_BELT'
  AND b.submitted_at>coalesce((SELECT max(v."recordedAt") FROM public.module_3_evaluations v WHERE v."userId"=b.student_id),'-infinity'::timestamptz) AND coalesce((public.oak_module_3_read(b.student_id)->>'eligible')::boolean,false)
 AND extract(year FROM age((p_start AT TIME ZONE 'Asia/Manila')::date,p."dateOfBirth"))>=band."minAge"
 AND (band."maxAge" IS NULL OR extract(year FROM age((p_start AT TIME ZONE 'Asia/Manila')::date,p."dateOfBirth"))<=band."maxAge")
 AND NOT EXISTS(SELECT 1 FROM public.belt_evaluation_applications newer WHERE newer.student_id=b.student_id
  AND (newer.submitted_at,newer.id)>(b.submitted_at,b.id));
END $fn$;
CREATE OR REPLACE FUNCTION public.oak_own_belt_evaluation_application(p_submit boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  actor uuid := public.oak_current_user_id();
  enrollment uuid;
  student_type text;
  eligible boolean := false;
  pending public.belt_evaluation_applications;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = actor AND role = 'STUDENT') THEN
    RAISE EXCEPTION 'Student session required' USING ERRCODE = '42501';
  END IF;

  IF p_submit THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:' || actor::text, 0));
  END IF;

  SELECT e.id, a."studentType"::text INTO enrollment, student_type
  FROM public.student_enrollments e
  JOIN public.registration_applications a ON a.id = e."applicationId" AND a."userId" = actor
  WHERE e."userId" = actor AND a.status = 'ENROLLED' AND a.stage = 'SUBMITTED';

  IF enrollment IS NOT NULL THEN
    eligible := student_type = 'EXPERIENCED'
      OR (student_type = 'NEW_WHITE_BELT'
        AND coalesce((public.oak_module_3_read(actor)->>'eligible')::boolean, false));
  END IF;

  IF student_type='NEW_WHITE_BELT' AND EXISTS(SELECT 1 FROM public.belt_evaluation_applications b
   WHERE b.student_id=actor AND b.reviewed_at IS NOT NULL
    AND b.submitted_at>coalesce((SELECT max(v."recordedAt") FROM public.module_3_evaluations v WHERE v."userId"=actor),'-infinity'::timestamptz)) THEN
   eligible:=false;
  END IF;
  SELECT * INTO pending FROM public.belt_evaluation_applications
  WHERE student_id = actor AND reviewed_at IS NULL;

  IF p_submit AND pending.id IS NULL THEN
    IF NOT eligible THEN RETURN NULL; END IF;

    INSERT INTO public.belt_evaluation_applications (enrollment_id, student_id)
    VALUES (enrollment, actor)
    ON CONFLICT (student_id) WHERE reviewed_at IS NULL DO NOTHING
    RETURNING * INTO pending;

    IF pending.id IS NULL THEN
      IF student_type='NEW_WHITE_BELT' AND EXISTS(SELECT 1 FROM public.belt_evaluation_applications b
   WHERE b.student_id=actor AND b.reviewed_at IS NOT NULL
    AND b.submitted_at>coalesce((SELECT max(v."recordedAt") FROM public.module_3_evaluations v WHERE v."userId"=actor),'-infinity'::timestamptz)) THEN
   eligible:=false;
  END IF;
  SELECT * INTO pending FROM public.belt_evaluation_applications
      WHERE student_id = actor AND reviewed_at IS NULL;
    END IF;
    IF pending.id IS NULL THEN RETURN NULL; END IF;
  END IF;

  RETURN jsonb_build_object('eligible', eligible, 'pending',
    CASE WHEN pending.id IS NOT NULL THEN
      jsonb_build_object('id', pending.id, 'submittedAt', pending.submitted_at)
    END);
END
$fn$;
CREATE OR REPLACE FUNCTION public.oak_module_3_checklist_record(p_student uuid,p_operation uuid,p_version integer,
 p_appointment uuid,p_appointment_version integer,p_checklist_version text,p_demonstrated text[],p_result text,p_remarks text,p_confirmed boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); previous public.module_checklist_attempts;
 source jsonb; curriculum jsonb:='[{"id":"foundations","label":"Foundations: Forms 1 and 2"},{"id":"self-defense","label":"Self-defense 1, 2, 3, 4 and 5"},{"id":"white-belt-self-defense","label":"White Belt self-defense"},{"id":"promotion-test","label":"Pre-assessment promotion test"},{"id":"questions","label":"Questions and answers"}]'::jsonb;
 demonstrated jsonb; request_hash text; saved_id uuid:=gen_random_uuid(); evaluated uuid; revision integer;
 saved_at timestamptz(3); head text; payload text; digest text; audited_at timestamptz(3);
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
 IF p_student IS NULL OR p_operation IS NULL OR p_version IS NULL OR p_version NOT BETWEEN 0 AND 2147483646
  OR p_appointment IS NULL OR p_appointment_version IS NULL OR p_appointment_version<1
  OR p_checklist_version IS DISTINCT FROM '2026-11-21-v1' OR p_demonstrated IS NULL OR cardinality(p_demonstrated)>5
  OR p_result IS NULL OR p_result NOT IN('Passed','Needs improvement') OR p_confirmed IS DISTINCT FROM true
  OR (p_remarks IS NOT NULL AND (p_remarks<>btrim(p_remarks) OR char_length(p_remarks) NOT BETWEEN 1 AND 1000)) THEN
  RETURN jsonb_build_object('outcome','INVALID'); END IF;
 IF (SELECT count(DISTINCT item) FROM unnest(p_demonstrated) item)<>cardinality(p_demonstrated)
  OR EXISTS(SELECT 1 FROM unnest(p_demonstrated) item WHERE item IS NULL OR NOT EXISTS(
   SELECT 1 FROM jsonb_array_elements(curriculum) criterion WHERE criterion->>'id'=item)) THEN
  RETURN jsonb_build_object('outcome','INVALID'); END IF;
 SELECT coalesce(jsonb_agg(item ORDER BY item),'[]'::jsonb) INTO demonstrated FROM unnest(p_demonstrated) item;
 request_hash:=encode(sha256(convert_to(jsonb_build_object('actor',actor,'student',p_student,'version',p_version,
  'appointment',p_appointment,'appointmentVersion',p_appointment_version,'checklistVersion',p_checklist_version,
  'demonstrated',demonstrated,'result',p_result,'remarks',p_remarks)::text,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||p_student::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.enrollment:'||p_student::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.checklist.operation:'||p_operation::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 PERFORM 1 FROM public.users WHERE id=actor AND role='ADMIN' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
 SELECT * INTO previous FROM public.module_checklist_attempts WHERE "operationId"=p_operation;
 IF FOUND THEN
  IF previous."actorId"<>actor OR previous."requestHash"<>request_hash THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  RETURN jsonb_build_object('outcome','OK','attemptId',previous.id,'attempt',previous.attempt,'replayed',true);
 END IF;
 -- Existing binary history shares the same attempt version. Never infer a new
 -- checklist for a historical binary record or overwrite its original receipt.
 IF EXISTS(SELECT 1 FROM public.module_3_evaluations WHERE "operationId"=p_operation)
  OR EXISTS(SELECT 1 FROM public.yellow_belt_promotions WHERE "operationId"=p_operation) THEN
  RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 source:=public.oak_module_checklist_appointment(p_student,p_appointment,p_appointment_version);
 IF source IS NULL THEN RETURN jsonb_build_object('outcome','NOT_READY'); END IF;
 IF NOT EXISTS(SELECT 1 FROM public.belt_evaluation_applications b
  JOIN public.student_enrollments e ON e.id=b.enrollment_id AND e."userId"=b.student_id
  JOIN public.registration_applications a ON a.id=e."applicationId" AND a."currentUserId"=p_student
  JOIN public.users u ON u.id=b.student_id
  WHERE b.id=(source->>'applicationId')::uuid AND b.student_id=p_student AND b.enrollment_id=(source->>'enrollmentId')::uuid
   AND b.submitted_at>coalesce((SELECT max(v."recordedAt") FROM public.module_3_evaluations v WHERE v."userId"=p_student),'-infinity'::timestamptz) AND b.reviewed_at IS NOT NULL AND a.stage='SUBMITTED' AND a.status IN('APPROVED','ENROLLED') AND a."studentType"='NEW_WHITE_BELT'
   AND u.role='STUDENT' AND u.status='ACTIVE' AND u."emailVerifiedAt" IS NOT NULL
   AND NOT EXISTS(SELECT 1 FROM public.belt_evaluation_applications newer WHERE newer.student_id=p_student
    AND (newer.submitted_at,newer.id)>(b.submitted_at,b.id))) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 SELECT coalesce(max(attempt),0) INTO revision FROM public.module_3_evaluations WHERE "userId"=p_student;
 IF revision<>p_version THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 -- Reuse authoritative prerequisite/promotion guards and retain legacy read
 -- compatibility. Needs improvement maps to legacy Failed, never to a belt grant.
 evaluated:=public.oak_module_3_write(p_student,p_operation,p_version,
  CASE WHEN p_result='Passed' THEN 'Passed' ELSE 'Failed' END,NULL,true);
 IF evaluated IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 saved_at:=clock_timestamp();
 INSERT INTO public.module_checklist_attempts(id,"studentId","actorId",module,attempt,"operationId","requestHash","checklistVersion","checklistSnapshot","demonstratedCriterionIds",result,remarks,"recordedAt")
 VALUES(saved_id,p_student,actor,3,revision+1,p_operation,request_hash,p_checklist_version,curriculum,demonstrated,p_result,p_remarks,saved_at);
 INSERT INTO public.module_checklist_appointments("attemptId","studentId","memberId","appointmentId","appointmentVersion","memberVersion","startsAt","endsAt","evaluationId")
 VALUES(saved_id,p_student,(source->>'memberId')::uuid,p_appointment,p_appointment_version,(source->>'memberVersion')::integer,
  (source->>'startsAt')::timestamptz,(source->>'endsAt')::timestamptz,evaluated);
 INSERT INTO public.module_checklist_notifications("attemptId","studentId",module,"createdAt") VALUES(saved_id,p_student,3,saved_at);
 payload:=encode(sha256(convert_to(jsonb_build_object('attemptId',saved_id)::text,'UTF8')),'hex');
 head:=public.oak_audit_head(); audited_at:=clock_timestamp();
 digest:=encode(sha256(convert_to(head||to_char(audited_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  ||actor::text||'MODULE_CHECKLIST_RECORDED'||'ModuleChecklist'||p_student::text||payload,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
 VALUES(gen_random_uuid(),audited_at,actor,'MODULE_CHECKLIST_RECORDED','ModuleChecklist',p_student::text,payload,head,digest);
 RETURN jsonb_build_object('outcome','OK','attemptId',saved_id,'attempt',revision+1,'replayed',false);
END $fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
