-- T007 Admin resource configuration only. No assignment/publication entry point.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
GRANT UPDATE(id) ON public.users TO oak_scheduling_owner;
CREATE POLICY scheduling_owner_user_lock ON public.users FOR UPDATE TO oak_scheduling_owner USING(true) WITH CHECK(true);
GRANT INSERT ON public.audit_logs TO oak_scheduling_owner;
CREATE POLICY scheduling_owner_audit ON public.audit_logs FOR INSERT TO oak_scheduling_owner
 WITH CHECK("userId"=public.oak_current_user_id());
GRANT EXECUTE ON FUNCTION public.oak_audit_head() TO oak_scheduling_owner;

CREATE FUNCTION public.oak_schedule_audit(p_target UUID,p_payload TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); head TEXT; recorded TIMESTAMPTZ(3); digest TEXT;
BEGIN
 IF actor IS NULL OR p_target IS NULL OR p_payload IS NULL OR p_payload!~'^[0-9a-f]{64}$' THEN
  RAISE EXCEPTION 'Invalid scheduling audit' USING ERRCODE='22023';
 END IF;
 head:=public.oak_audit_head(); recorded:=clock_timestamp();
 -- Same UTC millisecond chain formula as oak_guard_audit_insert; no raw names/windows in audit payload.
 digest:=encode(sha256(convert_to(head||to_char(recorded AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||
  actor::text||'SCHEDULING_RESOURCE_CHANGED'||'SchedulingResource'||p_target::text||p_payload,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
 VALUES(gen_random_uuid(),recorded,actor,'SCHEDULING_RESOURCE_CHANGED','SchedulingResource',p_target::text,p_payload,head,digest);
END $fn$;

CREATE FUNCTION public.oak_schedule_configure(p_operation UUID,p_kind TEXT,p_target UUID,p_version INTEGER,p_payload JSONB)
RETURNS TABLE(outcome TEXT,receipt JSONB)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); creating BOOLEAN:=p_target IS NULL; target UUID:=coalesce(p_target,gen_random_uuid());
 old_op public.scheduling_operations; old_coach public.scheduling_coaches; old_area public.training_areas;
 old_window public.scheduling_availability; name TEXT; enabled BOOLEAN; coach UUID; area UUID;
 begins TIMESTAMPTZ(3); ends TIMESTAMPTZ(3); normalized JSONB; digest TEXT; result JSONB; next_version INTEGER;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN') THEN
  RAISE EXCEPTION 'Admin required' USING ERRCODE='42501';
 END IF;
 -- Every future scheduling/config writer uses this same first lock, then Student/row locks, audit last.
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 PERFORM 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN' FOR SHARE;
 IF NOT FOUND OR public.oak_current_user_id() IS DISTINCT FROM actor THEN
  RAISE EXCEPTION 'Session required' USING ERRCODE='28000';
 END IF;
 IF p_operation IS NULL OR p_kind IS NULL OR p_kind NOT IN('coach','area','availability') OR
  (creating AND p_version IS NOT NULL) OR (NOT creating AND (p_version IS NULL OR p_version<1)) OR
  p_payload IS NULL OR jsonb_typeof(p_payload)<>'object' OR octet_length(p_payload::text)>4096 THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END IF;
 IF p_kind IN('coach','area') THEN
  IF p_payload-ARRAY['displayName','active']<>'{}'::jsonb OR jsonb_typeof(p_payload->'displayName') IS DISTINCT FROM 'string' OR
   (creating AND p_payload?'active') OR (NOT creating AND jsonb_typeof(p_payload->'active') IS DISTINCT FROM 'boolean') THEN
   RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
  END IF;
  name:=btrim(p_payload->>'displayName'); enabled:=CASE WHEN creating THEN true ELSE (p_payload->>'active')::boolean END;
  IF char_length(name) NOT BETWEEN 1 AND 120 THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
  normalized:=jsonb_build_object('displayName',name,'active',enabled);
 ELSE
  IF p_payload-ARRAY['coachId','areaId','startsAt','endsAt']<>'{}'::jsonb OR (p_payload?'coachId')=(p_payload?'areaId') OR
   jsonb_typeof(p_payload->'startsAt') IS DISTINCT FROM 'string' OR jsonb_typeof(p_payload->'endsAt') IS DISTINCT FROM 'string' OR
   jsonb_typeof(coalesce(p_payload->'coachId',p_payload->'areaId')) IS DISTINCT FROM 'string' THEN
   RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
  END IF;
  BEGIN
   IF (coalesce(p_payload->>'coachId',p_payload->>'areaId'))!~*'^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' OR
    (p_payload->>'startsAt')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' OR
    (p_payload->>'endsAt')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' THEN
    RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
   END IF;
   coach:=(p_payload->>'coachId')::uuid; area:=(p_payload->>'areaId')::uuid;
   begins:=(p_payload->>'startsAt')::timestamptz; ends:=(p_payload->>'endsAt')::timestamptz;
  EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow OR invalid_datetime_format THEN
   RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
  END;
  IF NOT isfinite(begins) OR NOT isfinite(ends) OR ends<=begins OR
   to_char(begins AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>p_payload->>'startsAt' OR
   to_char(ends AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>p_payload->>'endsAt' THEN
   RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
  END IF;
  normalized:=jsonb_build_object('coachId',coach,'areaId',area,'startsAt',p_payload->>'startsAt','endsAt',p_payload->>'endsAt');
 END IF;
 digest:=encode(sha256(convert_to(jsonb_build_object('kind',p_kind,'target',p_target,'version',p_version,'payload',normalized)::text,'UTF8')),'hex');
 SELECT o.* INTO old_op FROM public.scheduling_operations o WHERE o."operationId"=p_operation;
 IF old_op."operationId" IS NOT NULL THEN
  IF old_op."actorId"=actor AND old_op.kind='CONFIG' AND old_op."requestHash"=digest THEN
   RETURN QUERY SELECT 'OK'::text,old_op."resultSnapshot";
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; END IF;
  RETURN;
 END IF;
 IF p_kind='coach' THEN
  IF NOT creating THEN
   SELECT c.* INTO old_coach FROM public.scheduling_coaches c WHERE c.id=target FOR UPDATE;
   IF old_coach.id IS NULL THEN RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::jsonb; RETURN; END IF;
   IF old_coach.version<>p_version OR p_version=2147483647 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  END IF;
  IF NOT enabled AND EXISTS(SELECT 1 FROM public.group_training_sessions s WHERE s."coachId"=target AND s."endsAt">clock_timestamp()
   AND (s.state='PUBLISHED' OR (s.state='DRAFT' AND s."startsAt">clock_timestamp()))) THEN
   RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN;
  END IF;
  next_version:=CASE WHEN creating THEN 1 ELSE p_version+1 END;
  IF creating THEN INSERT INTO public.scheduling_coaches(id,"displayName","createdById") VALUES(target,name,actor);
  ELSE UPDATE public.scheduling_coaches SET "displayName"=name,active=enabled,version=next_version,"updatedAt"=clock_timestamp() WHERE id=target; END IF;
  result:=jsonb_build_object('id',target,'displayName',name,'active',enabled,'version',next_version);
 ELSIF p_kind='area' THEN
  IF NOT creating THEN
   SELECT a.* INTO old_area FROM public.training_areas a WHERE a.id=target FOR UPDATE;
   IF old_area.id IS NULL THEN RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::jsonb; RETURN; END IF;
   IF old_area.version<>p_version OR p_version=2147483647 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  END IF;
  IF NOT enabled AND EXISTS(SELECT 1 FROM public.group_training_sessions s WHERE s."areaId"=target AND s."endsAt">clock_timestamp()
   AND (s.state='PUBLISHED' OR (s.state='DRAFT' AND s."startsAt">clock_timestamp()))) THEN
   RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN;
  END IF;
  next_version:=CASE WHEN creating THEN 1 ELSE p_version+1 END;
  IF creating THEN INSERT INTO public.training_areas(id,"displayName","createdById") VALUES(target,name,actor);
  ELSE UPDATE public.training_areas SET "displayName"=name,active=enabled,version=next_version,"updatedAt"=clock_timestamp() WHERE id=target; END IF;
  result:=jsonb_build_object('id',target,'displayName',name,'active',enabled,'version',next_version);
 ELSE
  IF NOT creating THEN
   SELECT w.* INTO old_window FROM public.scheduling_availability w WHERE w.id=target FOR UPDATE;
   IF old_window.id IS NULL THEN RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::jsonb; RETURN; END IF;
   IF old_window.version<>p_version OR p_version=2147483647 OR coach IS DISTINCT FROM old_window."coachId" OR area IS DISTINCT FROM old_window."areaId" THEN
    RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN;
   END IF;
  END IF;
  IF coach IS NOT NULL THEN PERFORM 1 FROM public.scheduling_coaches c WHERE c.id=coach AND c.active FOR SHARE;
  ELSE PERFORM 1 FROM public.training_areas a WHERE a.id=area AND a.active FOR SHARE; END IF;
  IF NOT FOUND THEN RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::jsonb; RETURN; END IF;
  IF NOT creating AND EXISTS(SELECT 1 FROM public.group_training_sessions s
   WHERE ((coach IS NOT NULL AND s."coachId"=coach) OR (area IS NOT NULL AND s."areaId"=area))
    AND s."endsAt">clock_timestamp() AND (s.state='PUBLISHED' OR (s.state='DRAFT' AND s."startsAt">clock_timestamp()))
    AND NOT (begins<=s."startsAt" AND ends>=s."endsAt") AND NOT EXISTS(
     SELECT 1 FROM public.scheduling_availability w WHERE w.id<>target AND w."coachId" IS NOT DISTINCT FROM coach
      AND w."areaId" IS NOT DISTINCT FROM area AND w."startsAt"<=s."startsAt" AND w."endsAt">=s."endsAt")) THEN
   RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN;
  END IF;
  next_version:=CASE WHEN creating THEN 1 ELSE p_version+1 END;
  IF creating THEN INSERT INTO public.scheduling_availability(id,"coachId","areaId","startsAt","endsAt","createdById") VALUES(target,coach,area,begins,ends,actor);
  ELSE UPDATE public.scheduling_availability SET "startsAt"=begins,"endsAt"=ends,version=next_version,"updatedAt"=clock_timestamp() WHERE id=target; END IF;
  result:=jsonb_build_object('id',target,'coachId',coach,'areaId',area,'startsAt',p_payload->>'startsAt','endsAt',p_payload->>'endsAt','version',next_version);
 END IF;
 result:=jsonb_build_object('operationId',p_operation,'kind',p_kind,'record',result);
 INSERT INTO public.scheduling_operations("operationId","actorId",kind,"targetId","requestHash","resultSnapshot")
  VALUES(p_operation,actor,'CONFIG',target,digest,result);
 PERFORM public.oak_schedule_audit(target,digest);
 RETURN QUERY SELECT 'OK'::text,result;
END $fn$;

-- Grant before transfer; private helper never becomes a runtime entry point.
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
DO $secure$ DECLARE f RECORD; r TEXT; BEGIN
 FOR f IN SELECT p.oid::regprocedure AS signature,p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='public' AND p.proname IN('oak_schedule_audit','oak_schedule_configure') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,oak_runtime',f.signature);
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f.signature,r); END IF;
  END LOOP;
  IF f.proname='oak_schedule_configure' THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO oak_runtime',f.signature); END IF;
  EXECUTE format('ALTER FUNCTION %s OWNER TO oak_scheduling_owner',f.signature);
 END LOOP;
END $secure$;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
COMMIT;
