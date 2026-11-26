BEGIN;
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
CREATE FUNCTION public.oak_schedule_availability_pair_edit(p_operation uuid,p_coach_window uuid,p_area_window uuid,
 p_coach_version integer,p_area_version integer,p_start text,p_end text)
RETURNS TABLE(outcome text,receipt jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); prior public.scheduling_operations;
 coach public.scheduling_availability; area public.scheduling_availability; child record;
 digest text; result jsonb; records jsonb:='{}'; failure text; mode text;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_operation IS NULL OR p_coach_window IS NULL OR p_area_window IS NULL OR p_start IS NULL OR p_end IS NULL
  OR p_coach_version IS NULL OR p_area_version IS NULL THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb;RETURN;END IF;
 digest:=encode(sha256(convert_to(jsonb_build_object('kind','availability-pair-edit','coachWindowId',p_coach_window,
  'areaWindowId',p_area_window,'coachVersion',p_coach_version,'areaVersion',p_area_version,'startsAt',p_start,'endsAt',p_end)::text,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT * INTO prior FROM public.scheduling_operations WHERE "operationId"=p_operation;
 IF FOUND THEN
  IF prior."actorId"=actor AND prior.kind='CONFIG' AND prior."requestHash"=digest THEN RETURN QUERY SELECT 'OK'::text,prior."resultSnapshot";
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb;END IF;RETURN;
 END IF;
 SELECT * INTO coach FROM public.scheduling_availability WHERE id=p_coach_window FOR UPDATE;
 SELECT * INTO area FROM public.scheduling_availability WHERE id=p_area_window FOR UPDATE;
 IF coach.id IS NULL OR area.id IS NULL OR coach."coachId" IS NULL OR area."areaId" IS NULL
  OR coach.version<>p_coach_version OR area.version<>p_area_version
  OR coach."startsAt"<>area."startsAt" OR coach."endsAt"<>area."endsAt"
  OR (SELECT count(*) FROM public.scheduling_availability w WHERE w."areaId" IS NOT NULL AND w."startsAt"=coach."startsAt" AND w."endsAt"=coach."endsAt")<>1
 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb;RETURN;END IF;
 BEGIN
  FOREACH mode IN ARRAY ARRAY['coach','area'] LOOP
   SELECT * INTO child FROM public.oak_schedule_configure(gen_random_uuid(),'availability',
    CASE mode WHEN 'coach' THEN coach.id ELSE area.id END,
    CASE mode WHEN 'coach' THEN p_coach_version ELSE p_area_version END,
    jsonb_build_object(CASE mode WHEN 'coach' THEN 'coachId' ELSE 'areaId' END,
     CASE mode WHEN 'coach' THEN coach."coachId" ELSE area."areaId" END,'startsAt',p_start,'endsAt',p_end));
   IF child.outcome IS DISTINCT FROM 'OK' THEN failure:=coalesce(child.outcome,'CONFLICT');RAISE EXCEPTION 'Pair edit refused' USING ERRCODE='P0A01';END IF;
   records:=records||jsonb_build_object(mode,child.receipt->'record');
  END LOOP;
  result:=jsonb_build_object('operationId',p_operation,'kind','availability-pair','record',records);
  INSERT INTO public.scheduling_operations("operationId","actorId",kind,"targetId","requestHash","resultSnapshot") VALUES(p_operation,actor,'CONFIG',coach.id,digest,result);
  PERFORM public.oak_schedule_audit(coach.id,digest);
 EXCEPTION WHEN SQLSTATE 'P0A01' THEN RETURN QUERY SELECT failure,NULL::jsonb;RETURN;
 END;
 RETURN QUERY SELECT 'OK'::text,result;
END;
$fn$;
REVOKE ALL ON FUNCTION public.oak_schedule_availability_pair_edit(uuid,uuid,uuid,integer,integer,text,text) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_schedule_availability_pair_edit(uuid,uuid,uuid,integer,integer,text,text) TO oak_runtime;
RESET ROLE;
DO $acl$ DECLARE principal text;BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_schedule_availability_pair_edit(uuid,uuid,uuid,integer,integer,text,text) FROM %I',principal);
 END LOOP;
END;$acl$;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
COMMIT;
