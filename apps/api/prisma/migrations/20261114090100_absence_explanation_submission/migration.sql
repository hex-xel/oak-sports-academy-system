-- T018: own versioned explanation submission and original-operation recovery; no medical decisions.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;
CREATE FUNCTION public.oak_absence_submit(p_attendance UUID,p_operation UUID,p_version INTEGER,p_text TEXT,p_evidence UUID,p_hash TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID; a public.attendance_records%ROWTYPE; previous public.absence_requests%ROWTYPE;
 op public.absence_operations%ROWTYPE; e public.absence_evidence%ROWTYPE; new_id UUID; new_version INTEGER; saved TIMESTAMPTZ(3); receipt JSONB;
BEGIN
 actor:=public.oak_current_user_id();
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501'; END IF;
 IF p_attendance IS NULL OR p_operation IS NULL OR p_version IS NULL OR p_version<1 OR p_text IS NULL OR char_length(p_text) NOT BETWEEN 1 AND 500 OR
  btrim(p_text)<>p_text OR p_hash IS NULL OR p_hash!~'^[0-9a-f]{64}$' THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 SELECT * INTO a FROM public.attendance_records WHERE id=p_attendance AND "studentId"=actor;
 IF a.id IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 PERFORM 1 FROM public.package_entitlements WHERE id=a."entitlementId" AND "userId"=actor FOR UPDATE;
 SELECT * INTO a FROM public.attendance_records WHERE id=p_attendance AND "studentId"=actor FOR UPDATE;
 -- Match the evidence lock namespace: one operation UUID can never become a different intent kind.
 PERFORM pg_advisory_xact_lock(hashtextextended('absence-evidence:'||p_operation::text,0));
 SELECT * INTO op FROM public.absence_operations WHERE "operationId"=p_operation;
 IF op."operationId" IS NOT NULL THEN
  IF op."actorId"<>actor OR op.kind<>'SUBMIT' OR op."targetId"<>a.id OR op."requestHash"<>p_hash THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  -- Original receipt survives a later decision/correction; it is not a claim about current review state.
  RETURN jsonb_build_object('outcome','OK','replayed',true,'payload',op.receipt);
 END IF;
 IF a.mark<>'ABSENT' OR a.version<>p_version OR a."absenceEpisodeId" IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 SELECT * INTO previous FROM public.absence_requests WHERE "attendanceId"=a.id AND "episodeId"=a."absenceEpisodeId" ORDER BY version DESC LIMIT 1 FOR UPDATE;
 IF previous.id IS NOT NULL AND (previous.state<>'REJECTED' OR previous."supersededAt" IS NOT NULL) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 IF p_evidence IS NOT NULL THEN
  SELECT * INTO e FROM public.absence_evidence WHERE id=p_evidence AND "studentId"=actor AND "attendanceId"=a.id AND "episodeId"=a."absenceEpisodeId" FOR UPDATE;
  IF e.id IS NULL OR e.state<>'READY' OR e."cleanupPending" OR EXISTS(SELECT 1 FROM public.absence_requests WHERE "evidenceId"=e.id) THEN
   RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 END IF;
 new_id:=gen_random_uuid(); new_version:=coalesce(previous.version,0)+1; saved:=clock_timestamp();
 receipt:=jsonb_build_object('studentId',actor,'operationId',p_operation,'requestId',new_id,'attendanceId',a.id,'attendanceVersion',a.version,
  'version',new_version,'state','Pending','submittedAt',to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
 INSERT INTO public.absence_operations("operationId","actorId",kind,"targetId","requestHash",receipt) VALUES(p_operation,actor,'SUBMIT',a.id,p_hash,receipt);
 INSERT INTO public.absence_requests(id,"operationId","attendanceId","studentId","entitlementId","episodeId",version,explanation,"evidenceId","createdAt")
  VALUES(new_id,p_operation,a.id,actor,a."entitlementId",a."absenceEpisodeId",new_version,p_text,p_evidence,saved);
 RETURN jsonb_build_object('outcome','OK','replayed',false,'payload',receipt);
END $fn$;
CREATE FUNCTION public.oak_absence_submit_operation(p_operation UUID)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID; receipt JSONB;
BEGIN
 actor:=public.oak_current_user_id();
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501'; END IF;
 SELECT o.receipt INTO receipt FROM public.absence_operations o WHERE o."operationId"=p_operation AND o."actorId"=actor AND o.kind='SUBMIT';
 IF receipt IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 RETURN jsonb_build_object('outcome','OK','replayed',true,'payload',receipt);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_absence_submit(UUID,UUID,INTEGER,TEXT,UUID,TEXT),public.oak_absence_submit_operation(UUID) FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_absence_submit(UUID,UUID,INTEGER,TEXT,UUID,TEXT),public.oak_absence_submit_operation(UUID) FROM %I',r); END IF;
 END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION public.oak_absence_submit(UUID,UUID,INTEGER,TEXT,UUID,TEXT),public.oak_absence_submit_operation(UUID) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
COMMIT;
