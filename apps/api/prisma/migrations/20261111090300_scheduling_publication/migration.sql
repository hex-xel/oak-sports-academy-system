-- T009: explicit future Draft publication. No change/cancel, attendance or external delivery.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
CREATE FUNCTION public.oak_schedule_publish_audit(p_target UUID,p_hash TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); head TEXT; recorded TIMESTAMPTZ(3); digest TEXT;
BEGIN
 IF actor IS NULL OR p_target IS NULL OR p_hash IS NULL OR p_hash!~'^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'Invalid scheduling audit' USING ERRCODE='22023'; END IF;
 head:=public.oak_audit_head(); recorded:=clock_timestamp();
 digest:=encode(sha256(convert_to(head||to_char(recorded AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||
  actor::text||'SCHEDULE_PUBLISHED'||'TrainingSession'||p_target::text||p_hash,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
 VALUES(gen_random_uuid(),recorded,actor,'SCHEDULE_PUBLISHED','TrainingSession',p_target::text,p_hash,head,digest);
END $fn$;

CREATE FUNCTION public.oak_schedule_publish(p_session UUID,p_operation UUID,p_version INTEGER,p_confirmed BOOLEAN)
RETURNS TABLE(outcome TEXT,receipt JSONB)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); prior public.scheduling_operations; s public.group_training_sessions;
 coach public.scheduling_coaches; area public.training_areas; a public.session_assignments; student UUID; roster UUID[];
 checked TIMESTAMPTZ(3); revision UUID:=gen_random_uuid(); event_id UUID; event_ids JSONB:='[]'; assignment_ids JSONB:='[]';
 candidate JSONB; snapshots JSONB:='{}'; warnings JSONB:='[]'; own_snapshot JSONB; before_state JSONB; after_state JSONB; digest TEXT; result JSONB; event_index INTEGER:=0;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_session IS NULL OR p_operation IS NULL OR p_version IS NULL OR p_version NOT BETWEEN 1 AND 2147483646 OR p_confirmed IS DISTINCT FROM true THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END IF;
 digest:=encode(sha256(convert_to(jsonb_build_object('kind','publish','target',p_session,'version',p_version,'confirmed',true)::text,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 PERFORM 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN' FOR SHARE;
 IF NOT FOUND OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT o.* INTO prior FROM public.scheduling_operations o WHERE o."operationId"=p_operation;
 IF prior."operationId" IS NOT NULL THEN
  IF prior."actorId"=actor AND prior.kind='PUBLISH' AND prior."targetId"=p_session AND prior."requestHash"=digest THEN
   RETURN QUERY SELECT 'OK'::text,prior."resultSnapshot";
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; END IF; RETURN;
 END IF;
 SELECT coalesce(array_agg(x."studentId" ORDER BY x."studentId"),'{}'::uuid[]) INTO roster FROM public.session_assignments x WHERE x."sessionId"=p_session AND x.state='ACTIVE';
 IF cardinality(roster)>10 THEN RETURN QUERY SELECT 'CAPACITY'::text,NULL::jsonb; RETURN; END IF;
 FOREACH student IN ARRAY roster LOOP PERFORM pg_advisory_xact_lock(hashtextextended('oak.enrollment:'||student::text,0)); END LOOP;
 PERFORM 1 FROM public.users u WHERE u.id=ANY(roster) ORDER BY u.id FOR SHARE;
 PERFORM p.id FROM public.student_profiles p JOIN public.student_enrollments e ON e."applicationId"=p."applicationId" WHERE e."userId"=ANY(roster) ORDER BY p.id FOR SHARE OF p;
 PERFORM g.id FROM public.package_entitlements g WHERE g."userId"=ANY(roster) ORDER BY g.id FOR SHARE;
 SELECT x.* INTO s FROM public.group_training_sessions x WHERE x.id=p_session FOR UPDATE;
 IF s.id IS NULL THEN RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::jsonb; RETURN; END IF;
 IF s.state<>'DRAFT' OR s.version<>p_version THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 IF cardinality(roster)>s.capacity THEN RETURN QUERY SELECT 'CAPACITY'::text,NULL::jsonb; RETURN; END IF;
 IF cardinality(roster)<3 THEN RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN; END IF;
 SELECT c.* INTO coach FROM public.scheduling_coaches c WHERE c.id=s."coachId" FOR SHARE;
 SELECT x.* INTO area FROM public.training_areas x WHERE x.id=s."areaId" FOR SHARE;
 checked:=clock_timestamp();
 IF s."startsAt"<=checked OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 IF coach.id IS NULL OR area.id IS NULL OR NOT coach.active OR NOT area.active OR
  NOT EXISTS(SELECT 1 FROM public.scheduling_age_bands b WHERE b.id=s."ageBandId" AND b."policyVersion"=s."ageBandVersion") OR
  NOT EXISTS(SELECT 1 FROM public.scheduling_availability w WHERE w."coachId"=coach.id AND w."startsAt"<=s."startsAt" AND w."endsAt">=s."endsAt") OR
  NOT EXISTS(SELECT 1 FROM public.scheduling_availability w WHERE w."areaId"=area.id AND w."startsAt"<=s."startsAt" AND w."endsAt">=s."endsAt") THEN
  RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN;
 END IF;
 IF EXISTS(SELECT 1 FROM public.group_training_sessions x WHERE x.id<>s.id AND (x."coachId"=s."coachId" OR x."areaId"=s."areaId")
  AND (x.state='PUBLISHED' OR (x.state='DRAFT' AND x."startsAt">checked)) AND x."startsAt"<s."endsAt" AND x."endsAt">s."startsAt") THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN;
 END IF;
 FOR a IN SELECT x.* FROM public.session_assignments x WHERE x."sessionId"=s.id AND x.state='ACTIVE' ORDER BY x."studentId" FOR UPDATE LOOP
  candidate:=public.oak_schedule_candidate(a."studentId",s."startsAt",s."endsAt",s."ageBandId",s."studentType",s.program,s.id,checked);
  IF NOT (candidate->>'eligible')::boolean OR (candidate->>'entitlementId')::uuid IS DISTINCT FROM a."entitlementId" OR a."publishedAt" IS NOT NULL OR a.version=2147483647 THEN
   RETURN QUERY SELECT 'INELIGIBLE'::text,NULL::jsonb; RETURN;
  END IF;
  snapshots:=snapshots||jsonb_build_object(a.id::text,candidate->'snapshot');
  IF (candidate->>'weeklyCount')::integer<(candidate->>'frequency')::integer THEN warnings:=warnings||jsonb_build_array(jsonb_build_object('studentId',a."studentId",'code','WEEKLY_SHORTFALL')); END IF;
 END LOOP;
 IF s."startsAt"<=clock_timestamp() OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 before_state:=jsonb_build_object('state','DRAFT','version',s.version,'startsAt',s."startsAt",'endsAt',s."endsAt",'coachId',s."coachId",'areaId',s."areaId",'ageBandId',s."ageBandId",'studentType',s."studentType",'program',s.program,'capacity',s.capacity,'studentIds',to_jsonb(roster),'displaySnapshot',s."displaySnapshot");
 after_state:=before_state||jsonb_build_object('state','PUBLISHED','version',s.version+1,'displaySnapshot',jsonb_build_object('coachName',coach."displayName",'areaName',area."displayName"));
 UPDATE public.group_training_sessions SET state='PUBLISHED',version=s.version+1,"publishedAt"=checked,"updatedAt"=checked,"updatedById"=actor,
  "displaySnapshot"=jsonb_build_object('coachName',coach."displayName",'areaName',area."displayName") WHERE id=s.id;
 UPDATE public.session_assignments SET "publishedAt"=checked,version=version+1,"updatedAt"=checked,
  "eligibilitySnapshot"=snapshots->id::text WHERE "sessionId"=s.id AND state='ACTIVE';
 -- Operation and revision precede events so every recipient FK/guard can verify its evidence.
 FOR a IN SELECT x.* FROM public.session_assignments x WHERE x."sessionId"=s.id AND x.state='ACTIVE' ORDER BY x.id LOOP
  assignment_ids:=assignment_ids||jsonb_build_array(a.id); event_ids:=event_ids||jsonb_build_array(gen_random_uuid());
 END LOOP;
 result:=jsonb_build_object('operationId',p_operation,'targetId',s.id,'resource','session','version',s.version+1,'status','Published',
  'warnings',warnings,'revisionId',revision,'assignmentIds',assignment_ids,'eventIds',event_ids);
 INSERT INTO public.scheduling_operations("operationId","actorId",kind,"targetId","requestHash","resultSnapshot") VALUES(p_operation,actor,'PUBLISH',s.id,digest,result);
 INSERT INTO public.schedule_revisions(id,"sessionId",version,"actorId","operationId","beforeSnapshot","afterSnapshot") VALUES(revision,s.id,s.version+1,actor,p_operation,before_state,after_state);
 FOR a IN SELECT x.* FROM public.session_assignments x WHERE x."sessionId"=s.id AND x.state='ACTIVE' ORDER BY x.id LOOP
  event_id:=(event_ids->>event_index)::uuid; event_index:=event_index+1;
  own_snapshot:=jsonb_build_object('id',s.id,'assignmentId',a.id,'version',s.version+1,'revisionId',revision,
   'trainingKind',CASE WHEN s."studentType"='NEW_WHITE_BELT' THEN 'module-1-group' ELSE 'experienced-group' END,'program',s.program,
   'coachName',coach."displayName",'areaName',area."displayName",'startsAt',to_char(s."startsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'endsAt',to_char(s."endsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'timezone','Asia/Manila','status','Published','cancellationReason',NULL);
  INSERT INTO public.schedule_recipient_events(id,"recipientId","sessionId","assignmentId","revisionId",kind,"afterSnapshot") VALUES(event_id,a."studentId",s.id,a.id,revision,'ASSIGNED',own_snapshot);
 END LOOP;
 PERFORM public.oak_schedule_publish_audit(s.id,digest);
 RETURN QUERY SELECT 'OK'::text,result;
END $fn$;
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
DO $secure$ DECLARE f RECORD; r TEXT; BEGIN
 FOR f IN SELECT p.oid::regprocedure signature,p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='public' AND p.proname IN('oak_schedule_publish_audit','oak_schedule_publish') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,oak_runtime',f.signature);
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f.signature,r); END IF;
  END LOOP;
  IF f.proname='oak_schedule_publish' THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO oak_runtime',f.signature); END IF;
  EXECUTE format('ALTER FUNCTION %s OWNER TO oak_scheduling_owner',f.signature);
 END LOOP;
END $secure$;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
COMMIT;
