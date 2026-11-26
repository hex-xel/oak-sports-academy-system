BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
CREATE FUNCTION public.oak_module_3_checklist_sources(p_student uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE result jsonb;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=public.oak_current_user_id() AND role='ADMIN') THEN
  RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
 SELECT coalesce(jsonb_agg(item ORDER BY ended DESC,id DESC),'[]'::jsonb) INTO result FROM(
  SELECT s.id,s.ends_at AS ended,jsonb_build_object('id',s.id,'version',s.version,
   'startsAt',to_char(s.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'endsAt',to_char(s.ends_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'applicationId',m.application_id,'enrollmentId',m.enrollment_id) AS item
  FROM public.module_3_sessions s JOIN public.module_3_session_members m ON m.session_id=s.id
  WHERE m.student_id=p_student AND m.state='ACTIVE' AND s.state='PUBLISHED' AND s.published_at IS NOT NULL
   AND s.ends_at<=statement_timestamp() AND NOT EXISTS(SELECT 1 FROM public.module_checklist_appointments a
    WHERE a."appointmentId"=s.id AND a."studentId"=p_student)
  ORDER BY s.ends_at DESC,s.id DESC LIMIT 21
 ) sources;
 RETURN result;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_3_checklist_sources(uuid) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_module_3_checklist_sources(uuid) TO oak_enrollment_owner;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_3_checklist_editor(p_student uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE projection jsonb; sources jsonb; appointments jsonb; eligible boolean; revision integer; total integer;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=public.oak_current_user_id() AND role='ADMIN') THEN
  RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
 IF p_student IS NULL THEN RAISE EXCEPTION 'Student required' USING ERRCODE='22023'; END IF;
 projection:=public.oak_module_3_read(p_student);
 revision:=(projection->>'version')::integer;
 eligible:=coalesce((projection->>'eligible')::boolean,false) AND revision<2147483647;
 sources:=CASE WHEN eligible THEN public.oak_module_3_checklist_sources(p_student) ELSE '[]'::jsonb END;
 SELECT coalesce(jsonb_agg(item ORDER BY ordinal),'[]'::jsonb) INTO appointments FROM(
  SELECT (source-ARRAY['applicationId','enrollmentId']) AS item,ordinal
  FROM jsonb_array_elements(sources) WITH ORDINALITY AS candidates(source,ordinal)
  WHERE EXISTS(SELECT 1 FROM public.belt_evaluation_applications b
   JOIN public.student_enrollments e ON e.id=b.enrollment_id AND e."userId"=b.student_id
   JOIN public.registration_applications a ON a.id=e."applicationId" AND a."currentUserId"=p_student
   JOIN public.users u ON u.id=b.student_id
   WHERE b.id=(source->>'applicationId')::uuid AND b.enrollment_id=(source->>'enrollmentId')::uuid AND b.student_id=p_student
    AND b.reviewed_at IS NOT NULL AND a.stage='SUBMITTED' AND a.status IN('APPROVED','ENROLLED') AND a."studentType"='NEW_WHITE_BELT'
    AND u.role='STUDENT' AND u.status='ACTIVE' AND u."emailVerifiedAt" IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM public.belt_evaluation_applications newer WHERE newer.student_id=p_student
     AND (newer.submitted_at,newer.id)>(b.submitted_at,b.id)))
 ) valid;
 total:=jsonb_array_length(appointments);
 IF total>20 THEN appointments:=appointments-20; END IF;
 RETURN jsonb_build_object('studentId',p_student,'version',revision,'canRecord',eligible AND total>0,
  'appointments',appointments,'hasMore',jsonb_array_length(sources)>20,
  'retrievedAt',to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_3_checklist_editor(uuid) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_module_3_checklist_editor(uuid) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE principal text; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_3_checklist_sources(uuid),public.oak_module_3_checklist_editor(uuid) FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
