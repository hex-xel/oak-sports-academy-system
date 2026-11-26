-- One Admin action creates both dated resource windows atomically, reusing exact
-- existing matches. Historical single-resource windows and edits remain valid.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
CREATE FUNCTION public.oak_schedule_availability_pair(p_operation uuid,p_coach uuid,p_area uuid,p_start text,p_end text)
RETURNS TABLE(outcome text,receipt jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); prior public.scheduling_operations; existing public.scheduling_availability;
 begins timestamptz; ends timestamptz; digest text; result jsonb; records jsonb:='{}'; mode text; child record; failure text;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_operation IS NULL OR p_coach IS NULL OR p_area IS NULL OR p_start IS NULL OR p_end IS NULL THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END IF;
 BEGIN
  begins:=p_start::timestamptz; ends:=p_end::timestamptz;
 EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow OR invalid_datetime_format THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END;
 IF NOT isfinite(begins) OR NOT isfinite(ends) OR ends<=begins OR
  to_char(begins AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>p_start OR
  to_char(ends AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>p_end THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN;
 END IF;
 digest:=encode(sha256(convert_to(jsonb_build_object('kind','availability-pair','coachId',p_coach,'areaId',p_area,'startsAt',p_start,'endsAt',p_end)::text,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 PERFORM 1 FROM public.users WHERE id=actor AND role='ADMIN' FOR SHARE;
 IF NOT FOUND OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT * INTO prior FROM public.scheduling_operations WHERE "operationId"=p_operation;
 IF FOUND THEN
  IF prior."actorId"=actor AND prior.kind='CONFIG' AND prior."requestHash"=digest THEN
   RETURN QUERY SELECT 'OK'::text,prior."resultSnapshot";
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; END IF;
  RETURN;
 END IF;
 IF (SELECT count(*) FROM public.scheduling_coaches WHERE active)<>1 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 PERFORM 1 FROM public.scheduling_coaches WHERE id=p_coach AND active FOR SHARE;
 IF NOT FOUND THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 PERFORM 1 FROM public.training_areas WHERE id=p_area AND active FOR SHARE;
 IF NOT FOUND THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 -- A controlled second-child conflict must roll back the first child's writes
 -- even when the outer RPC returns an outcome instead of raising an SQL error.
 BEGIN
  FOREACH mode IN ARRAY ARRAY['coach','area'] LOOP
   SELECT w.* INTO existing FROM public.scheduling_availability w
    WHERE ((mode='coach' AND w."coachId"=p_coach AND w."areaId" IS NULL)
      OR (mode='area' AND w."areaId"=p_area AND w."coachId" IS NULL))
     AND w."startsAt"=begins AND w."endsAt"=ends ORDER BY w.id LIMIT 1;
   IF FOUND THEN
    result:=jsonb_build_object('id',existing.id,'coachId',existing."coachId",'areaId',existing."areaId",'startsAt',p_start,'endsAt',p_end,'version',existing.version);
   ELSE
    SELECT * INTO child FROM public.oak_schedule_configure(gen_random_uuid(),'availability',NULL,NULL,
     jsonb_build_object(CASE mode WHEN 'coach' THEN 'coachId' ELSE 'areaId' END,CASE mode WHEN 'coach' THEN p_coach ELSE p_area END,'startsAt',p_start,'endsAt',p_end));
    IF child.outcome IS DISTINCT FROM 'OK' THEN failure:=coalesce(child.outcome,'CONFLICT'); RAISE EXCEPTION 'Pair save refused' USING ERRCODE='P0A01'; END IF;
    result:=child.receipt->'record';
   END IF;
   records:=records||jsonb_build_object(mode,result);
  END LOOP;
  result:=jsonb_build_object('operationId',p_operation,'kind','availability-pair','record',records);
  INSERT INTO public.scheduling_operations("operationId","actorId",kind,"targetId","requestHash","resultSnapshot")
   VALUES(p_operation,actor,'CONFIG',(records->'coach'->>'id')::uuid,digest,result);
  PERFORM public.oak_schedule_audit((records->'coach'->>'id')::uuid,digest);
 EXCEPTION WHEN SQLSTATE 'P0A01' THEN RETURN QUERY SELECT failure,NULL::jsonb; RETURN;
 END;
 RETURN QUERY SELECT 'OK'::text,result;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_schedule_availability_pair(uuid,uuid,uuid,text,text) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_schedule_availability_pair(uuid,uuid,uuid,text,text) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
DO $acl$ DECLARE r text; BEGIN
 FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_schedule_availability_pair(uuid,uuid,uuid,text,text) FROM %I',r);
 END LOOP;
END $acl$;
COMMIT;
