-- Fix SQLSTATE42702: held is a PL/pgSQL record in both booking functions.
-- Keep the prior applied migration bytes; qualify the stale-source lookup with a distinct alias.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
CREATE OR REPLACE FUNCTION public.oak_schedule_draft(p_operation UUID,p_target UUID,p_version INTEGER,p_payload JSONB)
RETURNS TABLE(outcome TEXT,receipt JSONB)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); target UUID:=coalesce(p_target,gen_random_uuid()); old_op public.scheduling_operations;
 old_session public.group_training_sessions; band public.scheduling_age_bands; coach public.scheduling_coaches; area public.training_areas;
 begins TIMESTAMPTZ(3); ends TIMESTAMPTZ(3); checked TIMESTAMPTZ; category public."RegistrationStudentType"; prog TEXT; cap INTEGER;
 students UUID[]; student UUID; candidate JSONB; candidates JSONB:='{}'; warnings JSONB:='[]'; normalized JSONB; digest TEXT;
 result JSONB; revision UUID:=gen_random_uuid(); next_version INTEGER; before_state JSONB; after_state JSONB; held public.session_assignments;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_operation IS NULL OR (p_target IS NULL AND p_version IS NOT NULL) OR
  (p_target IS NOT NULL AND (p_version IS NULL OR p_version<1)) OR p_payload IS NULL OR jsonb_typeof(p_payload)<>'object' OR octet_length(p_payload::text)>8192 OR
  p_payload-ARRAY['startsAt','endsAt','ageBandId','coachId','areaId','studentType','program','capacity','studentIds']<>'{}'::jsonb OR
  jsonb_typeof(p_payload->'studentIds') IS DISTINCT FROM 'array' OR jsonb_typeof(p_payload->'capacity') IS DISTINCT FROM 'number' OR
  jsonb_typeof(p_payload->'startsAt') IS DISTINCT FROM 'string' OR
  (p_payload?'endsAt' AND jsonb_typeof(p_payload->'endsAt') IS DISTINCT FROM 'string') OR jsonb_typeof(p_payload->'ageBandId') IS DISTINCT FROM 'string' OR
  jsonb_typeof(p_payload->'coachId') IS DISTINCT FROM 'string' OR jsonb_typeof(p_payload->'areaId') IS DISTINCT FROM 'string' OR
  p_payload->>'studentType' IS NULL OR p_payload->>'studentType' NOT IN('newly-white-belt','experienced') THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END IF;
 IF jsonb_array_length(p_payload->'studentIds')>10 OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_payload->'studentIds') v WHERE jsonb_typeof(v)<>'string') THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END IF;
 BEGIN
  IF (p_payload->>'startsAt')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' OR
   (p_payload->>'capacity')!~'^[0-9]+$' OR EXISTS(SELECT 1 FROM jsonb_each_text(p_payload) v
    WHERE v.key IN('ageBandId','coachId','areaId') AND v.value!~*'^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$') OR
   EXISTS(SELECT 1 FROM jsonb_array_elements_text(p_payload->'studentIds') v WHERE v!~*'^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$') THEN
   RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
  END IF;
  begins:=(p_payload->>'startsAt')::timestamptz; ends:=CASE WHEN p_payload?'endsAt' THEN (p_payload->>'endsAt')::timestamptz ELSE begins+INTERVAL '90 minutes' END; cap:=(p_payload->>'capacity')::integer;
  SELECT coalesce(array_agg(v::uuid ORDER BY v::uuid),'{}'::uuid[]) INTO students FROM jsonb_array_elements_text(p_payload->'studentIds') v;
 EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow OR invalid_datetime_format OR numeric_value_out_of_range THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END;
 prog:=p_payload->>'program'; category:=CASE WHEN p_payload->>'studentType'='experienced' THEN 'EXPERIENCED'::public."RegistrationStudentType" ELSE 'NEW_WHITE_BELT'::public."RegistrationStudentType" END;
 IF NOT isfinite(begins) OR NOT isfinite(ends) THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 IF cap NOT BETWEEN 3 AND 10 OR ends<=begins OR
  mod(extract(epoch FROM (ends-begins)),60)<>0 OR
  (p_payload?'endsAt' AND (to_char(ends AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') IS DISTINCT FROM (p_payload->>'endsAt'))) OR to_char(begins AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>(p_payload->>'startsAt') OR
  cardinality(students)<>(SELECT count(DISTINCT v) FROM unnest(students) v) OR
  (category='NEW_WHITE_BELT' AND p_payload?'program') OR
  (category='EXPERIENCED' AND (prog IS NULL OR prog NOT IN('kyorugi','poomsae','mixed'))) THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 IF cardinality(students)>cap THEN RETURN QUERY SELECT 'CAPACITY'::text,NULL::jsonb; RETURN; END IF;
 normalized:=jsonb_build_object('startsAt',p_payload->>'startsAt','ageBandId',(p_payload->>'ageBandId')::uuid,
  'coachId',(p_payload->>'coachId')::uuid,'areaId',(p_payload->>'areaId')::uuid,'studentType',category,'program',prog,'capacity',cap,'studentIds',to_jsonb(students));
 -- Preserve the original default90-minute hash, including explicit equivalent ends.
 IF ends<>begins+INTERVAL '90 minutes' THEN normalized:=normalized||jsonb_build_object('endsAt',p_payload->>'endsAt'); END IF;
 digest:=encode(sha256(convert_to(jsonb_build_object('target',p_target,'version',p_version,'payload',normalized)::text,'UTF8')),'hex');
 -- Same first lock as T007; sorted enrollment keys coordinate with checkout/payment writers.
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 PERFORM 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN' FOR SHARE;
 IF NOT FOUND OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT o.* INTO old_op FROM public.scheduling_operations o WHERE o."operationId"=p_operation;
 IF old_op."operationId" IS NOT NULL THEN
  IF old_op."actorId"=actor AND old_op.kind IN('CREATE','UPDATE') AND old_op."requestHash"=digest THEN
   RETURN QUERY SELECT 'OK'::text,old_op."resultSnapshot";
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; END IF; RETURN;
 END IF;
 FOR student IN SELECT v FROM (SELECT unnest(students) v UNION SELECT a."studentId" FROM public.session_assignments a WHERE a."sessionId"=p_target AND a.state='ACTIVE') ids ORDER BY v LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||student::text,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('oak.enrollment:'||student::text,0));
 END LOOP;
 PERFORM 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN' FOR SHARE;
 IF NOT FOUND OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 PERFORM 1 FROM public.users u WHERE u.id=ANY(students) ORDER BY u.id FOR SHARE;
 PERFORM p.id FROM public.student_profiles p JOIN public.student_enrollments e ON e."applicationId"=p."applicationId" WHERE e."userId"=ANY(students) ORDER BY p.id FOR SHARE OF p;
 PERFORM g.id FROM public.package_entitlements g WHERE g."userId"=ANY(students) ORDER BY g.id FOR SHARE;
 IF p_target IS NOT NULL THEN
  SELECT s.* INTO old_session FROM public.group_training_sessions s WHERE s.id=target FOR UPDATE;
  IF old_session.id IS NULL THEN RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::jsonb; RETURN; END IF;
  IF old_session.state<>'DRAFT' OR old_session.version<>p_version OR p_version=2147483647 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 END IF;
 SELECT b.* INTO band FROM public.scheduling_age_bands b WHERE b.id=(p_payload->>'ageBandId')::uuid;
 SELECT c.* INTO coach FROM public.scheduling_coaches c WHERE c.id=(p_payload->>'coachId')::uuid FOR SHARE;
 SELECT a.* INTO area FROM public.training_areas a WHERE a.id=(p_payload->>'areaId')::uuid FOR SHARE;
 checked:=clock_timestamp();
 IF begins<=checked OR (old_session.id IS NOT NULL AND old_session."startsAt"<=checked) THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 IF band.id IS NULL OR coach.id IS NULL OR area.id IS NULL OR NOT coach.active OR NOT area.active THEN RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.scheduling_availability w WHERE w."coachId"=coach.id AND w."startsAt"<=begins AND w."endsAt">=ends) OR
  NOT EXISTS(SELECT 1 FROM public.scheduling_availability w WHERE w."areaId"=area.id AND w."startsAt"<=begins AND w."endsAt">=ends) THEN RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN; END IF;
 IF EXISTS(SELECT 1 FROM public.group_training_sessions s WHERE s.id<>target AND (s."coachId"=coach.id OR s."areaId"=area.id)
  AND (s.state='PUBLISHED' OR (s.state='DRAFT' AND s."startsAt">checked)) AND s."startsAt"<ends AND s."endsAt">begins) THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 FOREACH student IN ARRAY students LOOP
  candidate:=public.oak_schedule_candidate(student,begins,ends,band.id,category,prog,target,checked);
  IF NOT (candidate->>'eligible')::boolean THEN RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN; END IF;
  IF EXISTS(SELECT 1 FROM public.session_assignments prior_assignment WHERE prior_assignment."sessionId"=target AND prior_assignment."studentId"=student
    AND prior_assignment."entitlementId" IS DISTINCT FROM (candidate->>'entitlementId')::uuid) THEN
   RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN;
  END IF;
  candidates:=candidates||jsonb_build_object(student::text,candidate);
  IF (candidate->>'weeklyCount')::integer<(candidate->>'frequency')::integer THEN
   warnings:=warnings||jsonb_build_array(jsonb_build_object('studentId',student,'code','WEEKLY_SHORTFALL'));
  END IF;
 END LOOP;
 IF begins<=clock_timestamp() OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 next_version:=CASE WHEN p_target IS NULL THEN 1 ELSE p_version+1 END;
 IF p_target IS NULL THEN
  INSERT INTO public.group_training_sessions(id,"ageBandId","ageBandVersion","coachId","areaId","studentType",program,"startsAt","endsAt",capacity,"displaySnapshot","createdById","updatedById")
  VALUES(target,band.id,band."policyVersion",coach.id,area.id,category,prog,begins,ends,cap,jsonb_build_object('coachName',coach."displayName",'areaName',area."displayName"),actor,actor);
 ELSE
  SELECT jsonb_build_object('startsAt',old_session."startsAt",'endsAt',old_session."endsAt",'coachId',old_session."coachId",'areaId',old_session."areaId",'ageBandId',old_session."ageBandId",'studentType',old_session."studentType",'program',old_session.program,'capacity',old_session.capacity,
   'studentIds',coalesce((SELECT jsonb_agg(a."studentId" ORDER BY a."studentId") FROM public.session_assignments a WHERE a."sessionId"=target AND a.state='ACTIVE'),'[]'::jsonb)) INTO before_state;
  UPDATE public.group_training_sessions SET "ageBandId"=band.id,"ageBandVersion"=band."policyVersion","coachId"=coach.id,"areaId"=area.id,
   "studentType"=category,program=prog,"startsAt"=begins,"endsAt"=ends,capacity=cap,version=next_version,
   "displaySnapshot"=jsonb_build_object('coachName',coach."displayName",'areaName',area."displayName"),"updatedById"=actor,"updatedAt"=clock_timestamp() WHERE id=target;
 END IF;
 UPDATE public.session_assignments SET state='RELEASED',version=version+1,"releasedAt"=checked,"releaseReason"='Draft roster replaced',"updatedAt"=checked
 WHERE "sessionId"=target AND state='ACTIVE' AND NOT ("studentId"=ANY(students));
 FOREACH student IN ARRAY students LOOP
  candidate:=candidates->student::text;
  SELECT a.* INTO held FROM public.session_assignments a WHERE a."sessionId"=target AND a."studentId"=student;
  IF held.id IS NULL THEN
   INSERT INTO public.session_assignments(id,"sessionId","studentId","entitlementId","eligibilitySnapshot","createdById")
   VALUES(gen_random_uuid(),target,student,(candidate->>'entitlementId')::uuid,candidate->'snapshot',actor);
  ELSE
   IF held."entitlementId"<>(candidate->>'entitlementId')::uuid THEN RAISE EXCEPTION 'Immutable entitlement changed' USING ERRCODE='23514'; END IF;
   UPDATE public.session_assignments SET state='ACTIVE',version=version+1,"releasedAt"=NULL,"releaseReason"=NULL,
    "eligibilitySnapshot"=candidate->'snapshot',"updatedAt"=checked WHERE id=held.id;
  END IF;
 END LOOP;
 after_state:=normalized||jsonb_build_object('endsAt',to_char(ends AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
 result:=jsonb_build_object('operationId',p_operation,'targetId',target,'resource','session','version',next_version,'status','Draft','warnings',warnings,
  'revisionId',revision,'assignmentIds',coalesce((SELECT jsonb_agg(a.id ORDER BY a.id) FROM public.session_assignments a WHERE a."sessionId"=target AND a.state='ACTIVE'),'[]'::jsonb));
 INSERT INTO public.scheduling_operations("operationId","actorId",kind,"targetId","requestHash","resultSnapshot") VALUES(p_operation,actor,
  CASE WHEN p_target IS NULL THEN 'CREATE'::public."ScheduleMutationKind" ELSE 'UPDATE'::public."ScheduleMutationKind" END,target,digest,result);
 INSERT INTO public.schedule_revisions(id,"sessionId",version,"actorId","operationId","beforeSnapshot","afterSnapshot")
 VALUES(revision,target,next_version,actor,p_operation,before_state,after_state);
 PERFORM public.oak_schedule_draft_audit(target,digest);
 RETURN QUERY SELECT 'OK'::text,result;
END $fn$;
CREATE OR REPLACE FUNCTION public.oak_schedule_revise(p_operation UUID,p_target UUID,p_version INTEGER,p_payload JSONB,p_reason TEXT,p_confirmed BOOLEAN)
RETURNS TABLE(outcome TEXT,receipt JSONB)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); target UUID:=p_target; old_op public.scheduling_operations;
 old_session public.group_training_sessions; updated public.group_training_sessions; band public.scheduling_age_bands; coach public.scheduling_coaches; area public.training_areas;
 begins TIMESTAMPTZ(3); ends TIMESTAMPTZ(3); checked TIMESTAMPTZ; category public."RegistrationStudentType"; prog TEXT; cap INTEGER;
 students UUID[]; student UUID; candidate JSONB; candidates JSONB:='{}'; warnings JSONB:='[]'; normalized JSONB; digest TEXT;
 result JSONB; revision UUID:=gen_random_uuid(); next_version INTEGER; before_state JSONB; after_state JSONB; held public.session_assignments;
 before_details JSONB:='{}'; before_own JSONB; after_own JSONB; old_revision UUID; event_id UUID; event_ids JSONB:='[]';
 assignment_ids JSONB; released_ids JSONB; event_plan JSONB:='[]'; event_row JSONB; public_changed BOOLEAN;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_target IS NULL OR p_confirmed IS DISTINCT FROM true OR p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 1 AND 300 OR p_operation IS NULL OR (p_target IS NULL AND p_version IS NOT NULL) OR
  (p_target IS NOT NULL AND (p_version IS NULL OR p_version<1)) OR p_payload IS NULL OR jsonb_typeof(p_payload)<>'object' OR octet_length(p_payload::text)>8192 OR
  p_payload-ARRAY['startsAt','endsAt','ageBandId','coachId','areaId','studentType','program','capacity','studentIds']<>'{}'::jsonb OR
  jsonb_typeof(p_payload->'studentIds') IS DISTINCT FROM 'array' OR jsonb_typeof(p_payload->'capacity') IS DISTINCT FROM 'number' OR
  jsonb_typeof(p_payload->'startsAt') IS DISTINCT FROM 'string' OR
  (p_payload?'endsAt' AND jsonb_typeof(p_payload->'endsAt') IS DISTINCT FROM 'string') OR jsonb_typeof(p_payload->'ageBandId') IS DISTINCT FROM 'string' OR
  jsonb_typeof(p_payload->'coachId') IS DISTINCT FROM 'string' OR jsonb_typeof(p_payload->'areaId') IS DISTINCT FROM 'string' OR
  p_payload->>'studentType' IS NULL OR p_payload->>'studentType' NOT IN('newly-white-belt','experienced') THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END IF;
 IF jsonb_array_length(p_payload->'studentIds')>10 OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_payload->'studentIds') v WHERE jsonb_typeof(v)<>'string') THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END IF;
 BEGIN
  IF (p_payload->>'startsAt')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' OR
   (p_payload->>'capacity')!~'^[0-9]+$' OR EXISTS(SELECT 1 FROM jsonb_each_text(p_payload) v
    WHERE v.key IN('ageBandId','coachId','areaId') AND v.value!~*'^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$') OR
   EXISTS(SELECT 1 FROM jsonb_array_elements_text(p_payload->'studentIds') v WHERE v!~*'^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$') THEN
   RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
  END IF;
  begins:=(p_payload->>'startsAt')::timestamptz; ends:=CASE WHEN p_payload?'endsAt' THEN (p_payload->>'endsAt')::timestamptz ELSE begins+INTERVAL '90 minutes' END; cap:=(p_payload->>'capacity')::integer;
  SELECT coalesce(array_agg(v::uuid ORDER BY v::uuid),'{}'::uuid[]) INTO students FROM jsonb_array_elements_text(p_payload->'studentIds') v;
 EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow OR invalid_datetime_format OR numeric_value_out_of_range THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END;
 prog:=p_payload->>'program'; category:=CASE WHEN p_payload->>'studentType'='experienced' THEN 'EXPERIENCED'::public."RegistrationStudentType" ELSE 'NEW_WHITE_BELT'::public."RegistrationStudentType" END;
 IF NOT isfinite(begins) OR NOT isfinite(ends) THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 IF cap NOT BETWEEN 3 AND 10 OR ends<=begins OR
  mod(extract(epoch FROM (ends-begins)),60)<>0 OR
  (p_payload?'endsAt' AND (to_char(ends AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') IS DISTINCT FROM (p_payload->>'endsAt'))) OR to_char(begins AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>(p_payload->>'startsAt') OR
  cardinality(students)<>(SELECT count(DISTINCT v) FROM unnest(students) v) OR
  (category='NEW_WHITE_BELT' AND p_payload?'program') OR
  (category='EXPERIENCED' AND (prog IS NULL OR prog NOT IN('kyorugi','poomsae','mixed'))) THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 IF cardinality(students)>cap THEN RETURN QUERY SELECT 'CAPACITY'::text,NULL::jsonb; RETURN; END IF;
 normalized:=jsonb_build_object('startsAt',p_payload->>'startsAt','ageBandId',(p_payload->>'ageBandId')::uuid,
  'coachId',(p_payload->>'coachId')::uuid,'areaId',(p_payload->>'areaId')::uuid,'studentType',category,'program',prog,'capacity',cap,'studentIds',to_jsonb(students));
 -- Preserve the original default90-minute hash, including explicit equivalent ends.
 IF ends<>begins+INTERVAL '90 minutes' THEN normalized:=normalized||jsonb_build_object('endsAt',p_payload->>'endsAt'); END IF;
 digest:=encode(sha256(convert_to(jsonb_build_object('target',p_target,'kind','revise','version',p_version,'reason',btrim(p_reason),'payload',normalized)::text,'UTF8')),'hex');
 -- Same first lock as T007; sorted enrollment keys coordinate with checkout/payment writers.
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 PERFORM 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN' FOR SHARE;
 IF NOT FOUND OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT o.* INTO old_op FROM public.scheduling_operations o WHERE o."operationId"=p_operation;
 IF old_op."operationId" IS NOT NULL THEN
  IF old_op."actorId"=actor AND old_op.kind='UPDATE' AND old_op."targetId"=p_target AND old_op."requestHash"=digest THEN
   RETURN QUERY SELECT 'OK'::text,old_op."resultSnapshot";
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; END IF; RETURN;
 END IF;
 FOR student IN SELECT v FROM (SELECT unnest(students) v UNION SELECT a."studentId" FROM public.session_assignments a WHERE a."sessionId"=p_target AND a.state='ACTIVE') ids ORDER BY v LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||student::text,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('oak.enrollment:'||student::text,0));
 END LOOP;
 PERFORM 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN' FOR SHARE;
 IF NOT FOUND OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 PERFORM 1 FROM public.users u WHERE u.id=ANY(students) ORDER BY u.id FOR SHARE;
 PERFORM p.id FROM public.student_profiles p JOIN public.student_enrollments e ON e."applicationId"=p."applicationId" WHERE e."userId"=ANY(students) ORDER BY p.id FOR SHARE OF p;
 PERFORM g.id FROM public.package_entitlements g WHERE g."userId"=ANY(students) ORDER BY g.id FOR SHARE;
 IF p_target IS NOT NULL THEN
  SELECT s.* INTO old_session FROM public.group_training_sessions s WHERE s.id=target FOR UPDATE;
  IF old_session.id IS NULL THEN RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::jsonb; RETURN; END IF;
  IF old_session.state<>'PUBLISHED' OR old_session.version<>p_version OR p_version=2147483647 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 END IF;
 SELECT b.* INTO band FROM public.scheduling_age_bands b WHERE b.id=(p_payload->>'ageBandId')::uuid;
 SELECT c.* INTO coach FROM public.scheduling_coaches c WHERE c.id=(p_payload->>'coachId')::uuid FOR SHARE;
 SELECT a.* INTO area FROM public.training_areas a WHERE a.id=(p_payload->>'areaId')::uuid FOR SHARE;
 checked:=clock_timestamp();
 IF begins<=checked OR (old_session.id IS NOT NULL AND old_session."startsAt"<=checked) THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 IF band.id IS NULL OR coach.id IS NULL OR area.id IS NULL OR NOT coach.active OR NOT area.active THEN RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.scheduling_availability w WHERE w."coachId"=coach.id AND w."startsAt"<=begins AND w."endsAt">=ends) OR
  NOT EXISTS(SELECT 1 FROM public.scheduling_availability w WHERE w."areaId"=area.id AND w."startsAt"<=begins AND w."endsAt">=ends) THEN RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN; END IF;
 IF EXISTS(SELECT 1 FROM public.group_training_sessions s WHERE s.id<>target AND (s."coachId"=coach.id OR s."areaId"=area.id)
  AND (s.state='PUBLISHED' OR (s.state='DRAFT' AND s."startsAt">checked)) AND s."startsAt"<ends AND s."endsAt">begins) THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 FOREACH student IN ARRAY students LOOP
  candidate:=public.oak_schedule_candidate(student,begins,ends,band.id,category,prog,target,checked);
  IF NOT (candidate->>'eligible')::boolean THEN RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN; END IF;
  IF EXISTS(SELECT 1 FROM public.session_assignments prior_assignment WHERE prior_assignment."sessionId"=target AND prior_assignment."studentId"=student
    AND prior_assignment."entitlementId" IS DISTINCT FROM (candidate->>'entitlementId')::uuid) THEN
   RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN;
  END IF;
  candidates:=candidates||jsonb_build_object(student::text,candidate);
  IF (candidate->>'weeklyCount')::integer<(candidate->>'frequency')::integer THEN
   warnings:=warnings||jsonb_build_array(jsonb_build_object('studentId',student,'code','WEEKLY_SHORTFALL'));
  END IF;
 END LOOP;
 IF cardinality(students)<3 THEN RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN; END IF;
 IF EXISTS(SELECT 1 FROM public.session_assignments a WHERE a."sessionId"=target AND (a.state='ACTIVE' OR a."studentId"=ANY(students)) AND a.version=2147483647) THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 IF old_session."startsAt"<=clock_timestamp() OR begins<=clock_timestamp() OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 next_version:=p_version+1;
 p_reason:=btrim(p_reason);
 SELECT r.id INTO old_revision FROM public.schedule_revisions r WHERE r."sessionId"=target AND r.version=old_session.version;
 IF old_revision IS NULL THEN RAISE EXCEPTION 'Published revision required' USING ERRCODE='23514'; END IF;
 FOR held IN SELECT a.* FROM public.session_assignments a WHERE a."sessionId"=target AND a.state='ACTIVE' ORDER BY a.id FOR UPDATE LOOP
  before_details:=before_details||jsonb_build_object(held.id::text,public.oak_schedule_snapshot(old_session,held.id,old_revision));
 END LOOP;
 before_state:=to_jsonb(old_session)||jsonb_build_object('studentIds',coalesce((SELECT jsonb_agg(a."studentId" ORDER BY a."studentId") FROM public.session_assignments a WHERE a."sessionId"=target AND a.state='ACTIVE'),'[]'::jsonb));
 public_changed:=ROW(old_session."startsAt",old_session."endsAt",old_session."studentType",old_session.program,old_session."coachId",old_session."areaId",old_session."displaySnapshot") IS DISTINCT FROM
  ROW(begins,ends,category,prog,coach.id,area.id,jsonb_build_object('coachName',coach."displayName",'areaName',area."displayName"));
 UPDATE public.group_training_sessions SET "startsAt"=begins,"endsAt"=ends,"ageBandId"=band.id,"ageBandVersion"=band."policyVersion",
 "coachId"=coach.id,"areaId"=area.id,"studentType"=category,program=prog,capacity=cap,version=next_version,"updatedAt"=checked,"updatedById"=actor,
 "displaySnapshot"=jsonb_build_object('coachName',coach."displayName",'areaName',area."displayName") WHERE id=target RETURNING * INTO updated;
 SELECT coalesce(jsonb_agg(a.id ORDER BY a.id),'[]'::jsonb) INTO released_ids FROM public.session_assignments a
 WHERE a."sessionId"=target AND a.state='ACTIVE' AND NOT(a."studentId"=ANY(students));
 UPDATE public.session_assignments SET state='RELEASED',version=version+1,"releasedAt"=checked,"releaseReason"=p_reason,"updatedAt"=checked
 WHERE "sessionId"=target AND state='ACTIVE' AND NOT("studentId"=ANY(students));
 FOREACH student IN ARRAY students LOOP
  candidate:=candidates->student::text;
  SELECT a.* INTO held FROM public.session_assignments a WHERE a."sessionId"=target AND a."studentId"=student FOR UPDATE;
  IF held.id IS NULL THEN
   INSERT INTO public.session_assignments(id,"sessionId","studentId","entitlementId","eligibilitySnapshot","publishedAt","createdById")
   VALUES(gen_random_uuid(),target,student,(candidate->>'entitlementId')::uuid,candidate->'snapshot',checked,actor);
  ELSE
   IF held."entitlementId"<>(candidate->>'entitlementId')::uuid THEN RAISE EXCEPTION 'Immutable entitlement changed' USING ERRCODE='23514'; END IF;
   UPDATE public.session_assignments SET state='ACTIVE',version=version+1,"releasedAt"=NULL,"releaseReason"=NULL,
    "publishedAt"=coalesce("publishedAt",checked),"eligibilitySnapshot"=candidate->'snapshot',"updatedAt"=checked WHERE id=held.id;
  END IF;
 END LOOP;
 -- Build only affected recipients: retained Students get no roster-only notification.
 FOR held IN SELECT a.* FROM public.session_assignments a WHERE a."sessionId"=target AND (a.state='ACTIVE' OR before_details?a.id::text) ORDER BY a.id LOOP
  before_own:=before_details->held.id::text;
  IF held.state='RELEASED' THEN
   after_own:=before_own||jsonb_build_object('version',next_version,'revisionId',revision,'status','Cancelled','cancellationReason',p_reason);
  ELSE after_own:=public.oak_schedule_snapshot(updated,held.id,revision); END IF;
  IF held.state='RELEASED' OR before_own IS NULL OR public_changed THEN
   event_id:=gen_random_uuid(); event_ids:=event_ids||jsonb_build_array(event_id);
   event_plan:=event_plan||jsonb_build_array(jsonb_build_object('id',event_id,'recipientId',held."studentId",'assignmentId',held.id,
    'kind',CASE WHEN held.state='RELEASED' THEN 'CANCELLED' WHEN before_own IS NULL THEN 'ASSIGNED' ELSE 'CHANGED' END,'before',before_own,'after',after_own));
  END IF;
 END LOOP;
 SELECT coalesce(jsonb_agg(a.id ORDER BY a.id),'[]'::jsonb) INTO assignment_ids FROM public.session_assignments a WHERE a."sessionId"=target AND a.state='ACTIVE';
 after_state:=to_jsonb(updated)||jsonb_build_object('studentIds',to_jsonb(students));
 result:=jsonb_build_object('operationId',p_operation,'targetId',target,'resource','session','version',next_version,'status','Published','warnings',warnings,
  'revisionId',revision,'assignmentIds',assignment_ids,'releasedAssignmentIds',released_ids,'eventIds',event_ids);
 INSERT INTO public.scheduling_operations("operationId","actorId",kind,"targetId","requestHash","resultSnapshot") VALUES(p_operation,actor,'UPDATE',target,digest,result);
 INSERT INTO public.schedule_revisions(id,"sessionId",version,"actorId","operationId","beforeSnapshot","afterSnapshot",reason)
 VALUES(revision,target,next_version,actor,p_operation,before_state,after_state,p_reason);
 FOR event_row IN SELECT value FROM jsonb_array_elements(event_plan) LOOP
  INSERT INTO public.schedule_recipient_events(id,"recipientId","sessionId","assignmentId","revisionId",kind,"beforeSnapshot","afterSnapshot")
  VALUES((event_row->>'id')::uuid,(event_row->>'recipientId')::uuid,target,(event_row->>'assignmentId')::uuid,revision,(event_row->>'kind')::public."ScheduleEventKind",
   nullif(event_row->'before','null'::jsonb),event_row->'after');
 END LOOP;
 PERFORM public.oak_schedule_change_audit(target,digest,'SCHEDULE_CHANGED');
 IF old_session."startsAt"<=clock_timestamp() OR begins<=clock_timestamp() OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Scheduling cutoff changed' USING ERRCODE='40001'; END IF;
 RETURN QUERY SELECT 'OK'::text,result;
END $fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
COMMIT;
