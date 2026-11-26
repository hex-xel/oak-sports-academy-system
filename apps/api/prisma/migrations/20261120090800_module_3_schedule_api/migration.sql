BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
CREATE OR REPLACE FUNCTION public.oak_module_3_schedule_write(p_operation UUID,p_target UUID,p_version INTEGER,p_action TEXT,p_payload JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); target UUID:=coalesce(p_target,gen_random_uuid());
 previous public.module_3_sessions; operation public.module_3_schedule_operations;
 coach public.scheduling_coaches; area public.training_areas; band public.scheduling_age_bands;
 start_at TIMESTAMPTZ(3); end_at TIMESTAMPTZ(3); max_members INTEGER; next_state TEXT; revision INTEGER;
 applications UUID[]; students UUID[]; applicant UUID; student UUID; selected RECORD; reason TEXT;
 fingerprint TEXT; receipt JSONB; roster JSONB; saved TIMESTAMPTZ(3):=clock_timestamp();
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN
  RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
 IF p_operation IS NULL OR p_version IS NULL OR p_version<0 OR p_action IS NULL OR p_action NOT IN('SAVE','PUBLISH','CANCEL')
  OR p_payload IS NULL OR jsonb_typeof(p_payload)<>'object' OR octet_length(p_payload::text)>16384
  OR (p_target IS NULL AND (p_action<>'SAVE' OR p_version<>0)) THEN
  RETURN jsonb_build_object('outcome','INVALID'); END IF;
 fingerprint:=encode(sha256(convert_to(jsonb_build_object('target',p_target,'version',p_version,'action',p_action,'payload',p_payload)::text,'UTF8')),'hex');
 -- All class/trial/evaluation bookings share this lock. Student locks then coordinate module changes.
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 saved:=clock_timestamp();
 SELECT * INTO operation FROM public.module_3_schedule_operations WHERE operation_id=p_operation;
 IF operation.operation_id IS NOT NULL THEN
  IF operation.actor_id<>actor OR operation.request_hash<>fingerprint THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  RETURN jsonb_build_object('outcome','OK','receipt',operation.receipt);
 END IF;
 IF p_target IS NOT NULL THEN
  SELECT * INTO previous FROM public.module_3_sessions WHERE id=target FOR UPDATE;
  IF previous.id IS NULL OR previous.version<>p_version OR previous.state='CANCELLED' OR previous.starts_at<=saved THEN
   RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 END IF;
 reason:=nullif(btrim(p_payload->>'reason'),'');
 IF (p_action='CANCEL' OR previous.state='PUBLISHED') AND
  (reason IS NULL OR length(reason)>300 OR p_payload->'confirmed' IS DISTINCT FROM 'true'::jsonb) THEN
  RETURN jsonb_build_object('outcome','INVALID'); END IF;
 IF p_action='CANCEL' THEN
  FOR student IN SELECT student_id FROM public.module_3_session_members WHERE session_id=target AND state='ACTIVE' ORDER BY student_id LOOP
   PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||student::text,0));
  END LOOP;
  IF p_payload-ARRAY['reason','confirmed']<>'{}'::jsonb THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
  saved:=clock_timestamp();
  IF previous.starts_at<=saved THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  UPDATE public.module_3_sessions SET state='CANCELLED',version=version+1,cancelled_at=saved,cancellation_reason=reason,
   updated_by=actor,updated_at=saved WHERE id=target;
  UPDATE public.module_3_session_members SET state='RELEASED',version=version+1,released_at=saved,release_reason=reason
   WHERE session_id=target AND state='ACTIVE';
 ELSE
  IF p_payload-ARRAY['startsAt','endsAt','ageBandId','areaId','capacity','applicationIds','reason','confirmed']<>'{}'::jsonb
   OR jsonb_typeof(p_payload->'applicationIds') IS DISTINCT FROM 'array'
   OR jsonb_array_length(p_payload->'applicationIds')>10 THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
  BEGIN
   start_at:=(p_payload->>'startsAt')::timestamptz; end_at:=(p_payload->>'endsAt')::timestamptz;
   max_members:=(p_payload->>'capacity')::integer;
   SELECT array_agg(value::uuid ORDER BY value::uuid) INTO applications FROM jsonb_array_elements_text(p_payload->'applicationIds');
   SELECT * INTO band FROM public.scheduling_age_bands WHERE id=(p_payload->>'ageBandId')::uuid;
   SELECT * INTO area FROM public.training_areas WHERE id=(p_payload->>'areaId')::uuid AND active;
  EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow OR invalid_datetime_format OR numeric_value_out_of_range THEN
   RETURN jsonb_build_object('outcome','INVALID'); END;
  applications:=coalesce(applications,ARRAY[]::uuid[]);
  IF start_at IS NULL OR end_at IS NULL OR NOT isfinite(start_at) OR NOT isfinite(end_at) OR start_at<=saved OR end_at<=start_at
   OR mod(extract(epoch FROM end_at-start_at),60)<>0 OR max_members IS NULL OR max_members NOT BETWEEN 3 AND 10
   OR cardinality(applications)>max_members OR cardinality(applications)<>(SELECT count(DISTINCT x) FROM unnest(applications) x)
   OR band.id IS NULL OR area.id IS NULL OR (p_action='PUBLISH' AND p_payload->'confirmed' IS DISTINCT FROM 'true'::jsonb) THEN
   RETURN jsonb_build_object('outcome','INVALID'); END IF;
  next_state:=CASE WHEN p_action='PUBLISH' OR previous.state='PUBLISHED' THEN 'PUBLISHED' ELSE 'DRAFT' END;
  IF next_state='PUBLISHED' AND cardinality(applications)<3 THEN RETURN jsonb_build_object('outcome','CAPACITY'); END IF;
  IF (SELECT count(*) FROM public.scheduling_coaches WHERE active)<>1 THEN RETURN jsonb_build_object('outcome','INELIGIBLE'); END IF;
  SELECT * INTO coach FROM public.scheduling_coaches WHERE active FOR SHARE;
  IF NOT EXISTS(SELECT 1 FROM public.scheduling_availability w WHERE w."coachId"=coach.id AND w."startsAt"<=start_at AND end_at<=w."endsAt")
   OR NOT EXISTS(SELECT 1 FROM public.scheduling_availability w WHERE w."areaId"=area.id AND w."startsAt"<=start_at AND end_at<=w."endsAt") THEN
   RETURN jsonb_build_object('outcome','INELIGIBLE'); END IF;
  SELECT array_agg(DISTINCT student_id ORDER BY student_id) INTO students FROM public.belt_evaluation_applications WHERE id=ANY(applications);
  FOREACH student IN ARRAY coalesce(students,ARRAY[]::uuid[]) LOOP
   PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||student::text,0));
  END LOOP;
  roster:='[]'::jsonb;
  FOREACH applicant IN ARRAY applications LOOP
   SELECT * INTO selected FROM public.oak_module_3_schedule_member(applicant,start_at,band.id);
   IF selected."studentId" IS NULL THEN RETURN jsonb_build_object('outcome','INELIGIBLE'); END IF;
   roster:=roster||jsonb_build_array(jsonb_build_object('applicationId',applicant,'studentId',selected."studentId"));
  END LOOP;
  IF EXISTS(SELECT 1 FROM public.group_training_sessions s WHERE s.state<>'CANCELLED' AND s."startsAt"<end_at AND start_at<s."endsAt"
    AND (s."coachId"=coach.id OR s."areaId"=area.id OR EXISTS(SELECT 1 FROM public.session_assignments a WHERE a."sessionId"=s.id AND a.state='ACTIVE' AND a."studentId"=ANY(students))))
   OR EXISTS(SELECT 1 FROM public.module_3_sessions s WHERE s.id<>target AND s.state<>'CANCELLED' AND s.starts_at<end_at AND start_at<s.ends_at
    AND (s.coach_id=coach.id OR s.area_id=area.id OR EXISTS(SELECT 1 FROM public.module_3_session_members m WHERE m.session_id=s.id AND m.state='ACTIVE' AND m.student_id=ANY(students)))) THEN
   RETURN jsonb_build_object('outcome','OVERLAP'); END IF;
  saved:=clock_timestamp();
  IF start_at<=saved OR (previous.id IS NOT NULL AND previous.starts_at<=saved) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  IF previous.id IS NULL THEN
   INSERT INTO public.module_3_sessions(id,age_band_id,age_band_version,coach_id,area_id,starts_at,ends_at,capacity,state,display_snapshot,
    published_at,created_by,updated_by) VALUES(target,band.id,band."policyVersion",coach.id,area.id,start_at,end_at,max_members,next_state,
    jsonb_build_object('coachName',coach."displayName",'areaName',area."displayName"),CASE WHEN next_state='PUBLISHED' THEN saved END,actor,actor);
  ELSE
   UPDATE public.module_3_sessions SET age_band_id=band.id,age_band_version=band."policyVersion",coach_id=coach.id,area_id=area.id,
    starts_at=start_at,ends_at=end_at,capacity=max_members,state=next_state,version=version+1,
    display_snapshot=jsonb_build_object('coachName',coach."displayName",'areaName',area."displayName"),
    published_at=CASE WHEN next_state='PUBLISHED' THEN coalesce(published_at,saved) END,updated_by=actor,updated_at=saved WHERE id=target;
  END IF;
  UPDATE public.module_3_session_members SET state='RELEASED',version=version+1,released_at=saved,release_reason=coalesce(reason,'Draft roster changed')
   WHERE session_id=target AND state='ACTIVE' AND NOT(application_id=ANY(applications));
  INSERT INTO public.module_3_session_members(session_id,application_id,student_id,enrollment_id)
   SELECT target,b.id,b.student_id,b.enrollment_id FROM public.belt_evaluation_applications b WHERE b.id=ANY(applications)
   ON CONFLICT(session_id,student_id) DO UPDATE SET application_id=excluded.application_id,enrollment_id=excluded.enrollment_id,
    state='ACTIVE',version=module_3_session_members.version+1,released_at=NULL,release_reason=NULL;
 END IF;
 SELECT jsonb_build_object('operationId',p_operation,'sessionId',id,'version',version,'status',state,
  'startsAt',starts_at,'endsAt',ends_at,'capacity',capacity,'roster',coalesce((SELECT jsonb_agg(jsonb_build_object('applicationId',application_id,'studentId',student_id) ORDER BY student_id)
   FROM public.module_3_session_members WHERE session_id=target AND state='ACTIVE'),'[]'::jsonb)) INTO receipt FROM public.module_3_sessions WHERE id=target;
 INSERT INTO public.module_3_schedule_operations(operation_id,actor_id,session_id,action,request_hash,receipt)
  VALUES(p_operation,actor,target,p_action,fingerprint,receipt);
 PERFORM public.oak_schedule_audit(target,fingerprint);
 RETURN jsonb_build_object('outcome','OK','receipt',receipt);
END $fn$;
CREATE FUNCTION public.oak_module_3_schedule_read(p_own BOOLEAN,p_from TIMESTAMPTZ,p_to TIMESTAMPTZ,p_cursor UUID,p_limit INTEGER,p_target UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); is_admin BOOLEAN; items JSONB; next_id UUID;
BEGIN
 SELECT role='ADMIN' INTO is_admin FROM public.users WHERE id=actor;
 IF actor IS NULL OR p_own IS NULL OR (p_own AND NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT'))
  OR (NOT p_own AND is_admin IS DISTINCT FROM true) THEN RAISE EXCEPTION 'Authorized session required' USING ERRCODE='42501'; END IF;
 IF p_from IS NULL OR p_to IS NULL OR NOT isfinite(p_from) OR NOT isfinite(p_to) OR p_to<=p_from OR p_to-p_from>INTERVAL '42 days'
  OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 IF p_cursor IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.module_3_sessions s WHERE s.id=p_cursor
  AND s.starts_at>=p_from AND s.starts_at<p_to AND (NOT p_own OR (s.published_at IS NOT NULL AND EXISTS(
   SELECT 1 FROM public.module_3_session_members m WHERE m.session_id=s.id AND m.student_id=actor)))) THEN
  RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 WITH selected AS (
  SELECT s.* FROM public.module_3_sessions s WHERE s.starts_at>=p_from AND s.starts_at<p_to
   AND (p_target IS NULL OR s.id=p_target) AND (p_cursor IS NULL OR s.id>p_cursor)
   AND (NOT p_own OR (s.published_at IS NOT NULL AND EXISTS(SELECT 1 FROM public.module_3_session_members m WHERE m.session_id=s.id AND m.student_id=actor)))
   ORDER BY s.id LIMIT p_limit+1
 ), visible AS (SELECT * FROM selected ORDER BY id LIMIT p_limit)
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',s.id,'version',s.version,'status',s.state,
  'startsAt',to_char(s.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'endsAt',to_char(s.ends_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'coachId',s.coach_id,'areaId',s.area_id,'ageBandId',s.age_band_id,'capacity',s.capacity,
  'coachName',s.display_snapshot->>'coachName','areaName',s.display_snapshot->>'areaName','cancellationReason',s.cancellation_reason,
  'membership',CASE WHEN p_own THEN (SELECT m.state FROM public.module_3_session_members m WHERE m.session_id=s.id AND m.student_id=actor) END,
  'roster',CASE WHEN p_own THEN NULL ELSE coalesce((SELECT jsonb_agg(jsonb_build_object('applicationId',m.application_id,'studentId',m.student_id) ORDER BY m.student_id)
   FROM public.module_3_session_members m WHERE m.session_id=s.id AND m.state='ACTIVE'),'[]'::jsonb) END) ORDER BY s.id),'[]'::jsonb),
  CASE WHEN (SELECT count(*) FROM selected)>p_limit THEN (SELECT id FROM visible ORDER BY id DESC LIMIT 1) END INTO items,next_id FROM visible s;
 RETURN jsonb_build_object('outcome','OK','page',jsonb_build_object('studentId',CASE WHEN p_own THEN actor END,
  'items',items,'nextCursor',next_id));
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_3_schedule_read(BOOLEAN,TIMESTAMPTZ,TIMESTAMPTZ,UUID,INTEGER,UUID) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_module_3_schedule_read(BOOLEAN,TIMESTAMPTZ,TIMESTAMPTZ,UUID,INTEGER,UUID),
 public.oak_module_3_schedule_write(UUID,UUID,INTEGER,TEXT,JSONB) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
DO $acl$ DECLARE principal TEXT; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_3_schedule_read(BOOLEAN,TIMESTAMPTZ,TIMESTAMPTZ,UUID,INTEGER,UUID),public.oak_module_3_schedule_write(UUID,UUID,INTEGER,TEXT,JSONB) FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
