-- Internal Elite draft writes reuse the existing locked assignment ledger.
-- Derived from 20261114091000; Group entry points and both rollout gates remain unchanged.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
CREATE FUNCTION public.oak_schedule_elite_draft(p_operation UUID,p_target UUID,p_version INTEGER,p_payload JSONB)
RETURNS TABLE(outcome TEXT,receipt JSONB)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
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
  p_payload->>'studentType' IS NULL OR p_payload->>'studentType'<>'experienced' THEN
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
  begins:=(p_payload->>'startsAt')::timestamptz; ends:=CASE WHEN p_payload?'endsAt' THEN (p_payload->>'endsAt')::timestamptz ELSE begins+INTERVAL '60 minutes' END; cap:=(p_payload->>'capacity')::integer;
  SELECT coalesce(array_agg(v::uuid ORDER BY v::uuid),'{}'::uuid[]) INTO students FROM jsonb_array_elements_text(p_payload->'studentIds') v;
 EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow OR invalid_datetime_format OR numeric_value_out_of_range THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END;
 prog:=p_payload->>'program'; category:=CASE WHEN p_payload->>'studentType'='experienced' THEN 'EXPERIENCED'::public."RegistrationStudentType" ELSE 'NEW_WHITE_BELT'::public."RegistrationStudentType" END;
 IF NOT isfinite(begins) OR NOT isfinite(ends) THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 IF cap<>1 OR ends<=begins OR
  mod(extract(epoch FROM (ends-begins)),60)<>0 OR
  (p_payload?'endsAt' AND (to_char(ends AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') IS DISTINCT FROM (p_payload->>'endsAt'))) OR to_char(begins AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>(p_payload->>'startsAt') OR
  cardinality(students)<>(SELECT count(DISTINCT v) FROM unnest(students) v) OR
  (category='NEW_WHITE_BELT' AND p_payload?'program') OR
  (category='EXPERIENCED' AND (prog IS NULL OR prog NOT IN('kyorugi','poomsae','mixed'))) THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 IF cardinality(students)>cap THEN RETURN QUERY SELECT 'CAPACITY'::text,NULL::jsonb; RETURN; END IF;
 normalized:=jsonb_build_object('startsAt',p_payload->>'startsAt','ageBandId',(p_payload->>'ageBandId')::uuid,
  'coachId',(p_payload->>'coachId')::uuid,'areaId',(p_payload->>'areaId')::uuid,'studentType',category,'program',prog,'capacity',cap,'studentIds',to_jsonb(students));
 -- Canonical one-hour defaults replay identically; class identity cannot collide with Group operations.
 IF ends<>begins+INTERVAL '60 minutes' THEN normalized:=normalized||jsonb_build_object('endsAt',p_payload->>'endsAt'); END IF;
 normalized:=normalized||jsonb_build_object('classType','ELITE');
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
  IF old_session."classType"<>'ELITE' OR old_session.state<>'DRAFT' OR old_session.version<>p_version OR p_version=2147483647 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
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
  candidate:=public.oak_schedule_typed_candidate(student,begins,ends,band.id,category,prog,target,checked,'ELITE');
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
  INSERT INTO public.group_training_sessions("classType",id,"ageBandId","ageBandVersion","coachId","areaId","studentType",program,"startsAt","endsAt",capacity,"displaySnapshot","createdById","updatedById")
  VALUES('ELITE',target,band.id,band."policyVersion",coach.id,area.id,category,prog,begins,ends,cap,jsonb_build_object('coachName',coach."displayName",'areaName',area."displayName"),actor,actor);
 ELSE
  SELECT jsonb_build_object('classType',old_session."classType",'startsAt',old_session."startsAt",'endsAt',old_session."endsAt",'coachId',old_session."coachId",'areaId',old_session."areaId",'ageBandId',old_session."ageBandId",'studentType',old_session."studentType",'program',old_session.program,'capacity',old_session.capacity,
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
REVOKE ALL ON FUNCTION public.oak_schedule_elite_draft(UUID,UUID,INTEGER,JSONB) FROM PUBLIC,oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
DO $acl$ DECLARE principal TEXT; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_schedule_elite_draft(UUID,UUID,INTEGER,JSONB) FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
