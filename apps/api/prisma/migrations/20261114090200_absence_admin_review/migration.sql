-- T019: bounded Admin explanation review and explicit future-only medical credit decisions.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;
CREATE FUNCTION public.oak_absence_admin_summary(q public.absence_requests) RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT jsonb_build_object('id',q.id,'studentId',q."studentId",'studentName',coalesce(nullif(btrim(concat_ws(' ',p."firstName",p.surname)),''),nullif(btrim(u."displayName"),''),'Student'),
 'attendanceId',a.id,'attendanceVersion',a.version,'requestVersion',q.version,'state',CASE q.state WHEN 'PENDING' THEN 'Pending' WHEN 'APPROVED' THEN 'Approved' ELSE 'Rejected' END,
 'superseded',q."supersededAt" IS NOT NULL OR a."absenceEpisodeId" IS DISTINCT FROM q."episodeId",
 'startsAt',to_char(s."startsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'endsAt',to_char(s."endsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'coachName',s."displaySnapshot"->>'coachName','submittedAt',to_char(q."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
 FROM public.attendance_records a JOIN public.group_training_sessions s ON s.id=a."sessionId"
 JOIN public.users u ON u.id=q."studentId" JOIN public.package_entitlements g ON g.id=a."entitlementId"
 JOIN public.student_enrollments en ON en.id=g."enrollmentId" LEFT JOIN public.student_profiles p ON p."applicationId"=en."applicationId" WHERE a.id=q."attendanceId"
$fn$;
CREATE FUNCTION public.oak_absence_admin_queue(p_state TEXT,p_cursor UUID,p_created TIMESTAMPTZ,p_limit INTEGER)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID; q public.absence_requests%ROWTYPE; last_row public.absence_requests%ROWTYPE; items JSONB:='[]'::jsonb; anchor JSONB:=NULL;
BEGIN
 actor:=public.oak_current_user_id(); IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501'; END IF;
 IF p_state IS NULL OR p_state NOT IN('Pending','Approved','Rejected') OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR
  (p_cursor IS NULL) IS DISTINCT FROM (p_created IS NULL) THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 IF p_cursor IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.absence_requests r JOIN public.attendance_records a ON a.id=r."attendanceId"
  WHERE r.id=p_cursor AND r."createdAt"=p_created AND r.state=upper(p_state) AND r."supersededAt" IS NULL AND a.mark='ABSENT' AND a."absenceEpisodeId"=r."episodeId"
  AND NOT EXISTS(SELECT 1 FROM public.absence_requests newer WHERE newer."attendanceId"=r."attendanceId" AND newer."episodeId"=r."episodeId" AND newer.version>r.version)) THEN
  RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 FOR q IN SELECT r.* FROM public.absence_requests r JOIN public.attendance_records a ON a.id=r."attendanceId"
  WHERE r.state=upper(p_state) AND r."supersededAt" IS NULL AND a.mark='ABSENT' AND a."absenceEpisodeId"=r."episodeId"
  AND NOT EXISTS(SELECT 1 FROM public.absence_requests newer WHERE newer."attendanceId"=r."attendanceId" AND newer."episodeId"=r."episodeId" AND newer.version>r.version)
  AND (p_cursor IS NULL OR (r."createdAt",r.id)<(p_created,p_cursor)) ORDER BY r."createdAt" DESC,r.id DESC LIMIT p_limit+1 LOOP
  IF jsonb_array_length(items)=p_limit THEN anchor:=jsonb_build_object('id',last_row.id,'createdAt',to_char(last_row."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')); EXIT; END IF;
  items:=items||jsonb_build_array(public.oak_absence_admin_summary(q)); last_row:=q;
 END LOOP;
 RETURN jsonb_build_object('outcome','OK','payload',jsonb_build_object('state',p_state,'retrievedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'items',items,'cursor',anchor));
END $fn$;
CREATE FUNCTION public.oak_absence_admin_detail(p_request UUID,p_cursor UUID,p_limit INTEGER)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID; q public.absence_requests%ROWTYPE; a public.attendance_records%ROWTYPE; g public.package_entitlements%ROWTYPE;
 r public.absence_requests%ROWTYPE; before_version INTEGER; items JSONB:='[]'::jsonb; last_id UUID; next_id UUID:=NULL; reserved INTEGER; credit_state TEXT;
BEGIN
 actor:=public.oak_current_user_id(); IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501'; END IF;
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 SELECT * INTO q FROM public.absence_requests WHERE id=p_request; IF q.id IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 SELECT * INTO a FROM public.attendance_records WHERE id=q."attendanceId";
 SELECT * INTO g FROM public.package_entitlements WHERE id=q."entitlementId";
 IF p_cursor IS NOT NULL THEN SELECT version INTO before_version FROM public.absence_requests WHERE id=p_cursor AND "attendanceId"=q."attendanceId" AND "episodeId"=q."episodeId";
  IF before_version IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF; END IF;
 FOR r IN SELECT * FROM public.absence_requests WHERE "attendanceId"=q."attendanceId" AND "episodeId"=q."episodeId" AND (p_cursor IS NULL OR version<before_version) ORDER BY version DESC LIMIT p_limit+1 LOOP
  IF jsonb_array_length(items)=p_limit THEN next_id:=last_id; EXIT; END IF;
  items:=items||jsonb_build_array(public.oak_attendance_request_projection(r)); last_id:=r.id;
 END LOOP;
 SELECT count(*)::integer INTO reserved FROM public.session_assignments x JOIN public.group_training_sessions s ON s.id=x."sessionId"
  WHERE x."entitlementId"=g.id AND x."studentId"=q."studentId" AND x.state='ACTIVE' AND s.state IN('DRAFT','PUBLISHED')
  AND NOT EXISTS(SELECT 1 FROM public.attendance_records ar WHERE ar."assignmentId"=x.id AND ar.debit=1);
 SELECT CASE state WHEN 'AVAILABLE' THEN 'Available' ELSE 'Void' END INTO credit_state FROM public.medical_carry_credits WHERE "attendanceId"=a.id;
 RETURN jsonb_build_object('outcome','OK','payload',jsonb_build_object('retrievedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'summary',public.oak_absence_admin_summary(q),'request',public.oak_attendance_request_projection(q),'history',items,'nextCursor',next_id,
  'canDecide',q.state='PENDING' AND q."supersededAt" IS NULL AND a.mark='ABSENT' AND a.debit=1 AND a."absenceEpisodeId"=q."episodeId",
  'balance',jsonb_build_object('totalSessions',g."totalSessions",'usedSessions',g."usedSessions",'remainingSessions',g."totalSessions"-g."usedSessions",'unconsumedReservations',reserved),'medicalCreditState',credit_state));
END $fn$;
CREATE FUNCTION public.oak_absence_decide(p_request UUID,p_operation UUID,p_request_version INTEGER,p_attendance_version INTEGER,p_decision TEXT,p_reason TEXT,p_hash TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID; q public.absence_requests%ROWTYPE; a public.attendance_records%ROWTYPE; op public.absence_operations%ROWTYPE;
 c public.medical_carry_credits%ROWTYPE; e public.absence_evidence%ROWTYPE; decision_id UUID; credit_id UUID:=NULL; revision_id UUID:=NULL; credit_version INTEGER:=NULL; saved TIMESTAMPTZ(3); receipt JSONB;
BEGIN
 actor:=public.oak_current_user_id(); IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501'; END IF;
 IF p_operation IS NULL OR p_request_version IS NULL OR p_request_version<1 OR p_attendance_version IS NULL OR p_attendance_version<1 OR p_decision IS NULL OR p_decision NOT IN('ApproveMedical','Reject') OR
  p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 300 OR btrim(p_reason)<>p_reason OR p_hash IS NULL OR p_hash!~'^[0-9a-f]{64}$' THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 SELECT * INTO q FROM public.absence_requests WHERE id=p_request; IF q.id IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 PERFORM 1 FROM public.package_entitlements WHERE id=q."entitlementId" FOR UPDATE;
 SELECT * INTO a FROM public.attendance_records WHERE id=q."attendanceId" FOR UPDATE;
 PERFORM pg_advisory_xact_lock(hashtextextended('absence-evidence:'||p_operation::text,0));
 SELECT * INTO op FROM public.absence_operations WHERE "operationId"=p_operation;
 IF op."operationId" IS NOT NULL THEN
  IF op."actorId"<>actor OR op.kind<>'DECIDE' OR op."targetId"<>p_request OR op."requestHash"<>p_hash THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  RETURN jsonb_build_object('outcome','OK','replayed',true,'payload',op.receipt);
 END IF;
 SELECT * INTO q FROM public.absence_requests WHERE id=p_request FOR UPDATE;
 IF q.state<>'PENDING' OR q.version<>p_request_version OR q."supersededAt" IS NOT NULL OR a.mark<>'ABSENT' OR a.debit<>1 OR a.version<>p_attendance_version OR a."absenceEpisodeId" IS DISTINCT FROM q."episodeId" THEN
  RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 IF q."evidenceId" IS NOT NULL THEN
  SELECT * INTO e FROM public.absence_evidence WHERE id=q."evidenceId" AND "attendanceId"=a.id AND "studentId"=q."studentId" AND "episodeId"=q."episodeId" FOR UPDATE;
  IF e.id IS NULL OR e.state<>'READY' OR e."cleanupPending" THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 END IF;
 SELECT * INTO c FROM public.medical_carry_credits WHERE "attendanceId"=a.id FOR UPDATE;
 IF p_decision='ApproveMedical' THEN
  IF c.state='AVAILABLE' THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  credit_id:=coalesce(c.id,gen_random_uuid()); revision_id:=gen_random_uuid(); credit_version:=coalesce(c.version,0)+1;
 END IF;
 decision_id:=gen_random_uuid(); saved:=clock_timestamp();
 receipt:=jsonb_build_object('operationId',p_operation,'requestId',q.id,'decisionId',decision_id,'attendanceId',a.id,'attendanceVersion',a.version,'requestVersion',q.version,
  'decision',p_decision,'state',CASE p_decision WHEN 'ApproveMedical' THEN 'Approved' ELSE 'Rejected' END,'creditId',credit_id,'creditRevisionId',revision_id,'creditVersion',credit_version,
  'medicalCreditState',CASE WHEN credit_id IS NOT NULL THEN 'Available' ELSE NULL END,'decidedAt',to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
 INSERT INTO public.absence_operations("operationId","actorId",kind,"targetId","requestHash",receipt) VALUES(p_operation,actor,'DECIDE',q.id,p_hash,receipt);
 INSERT INTO public.absence_decisions(id,"requestId","attendanceId","studentId","episodeId","operationId","actorId","expectedAttendanceVersion",decision,reason,"createdAt")
  VALUES(decision_id,q.id,a.id,q."studentId",q."episodeId",p_operation,actor,a.version,CASE p_decision WHEN 'ApproveMedical' THEN 'APPROVE_MEDICAL' ELSE 'REJECT' END,p_reason,saved);
 UPDATE public.absence_requests SET state=CASE p_decision WHEN 'ApproveMedical' THEN 'APPROVED' ELSE 'REJECTED' END WHERE id=q.id;
 IF credit_id IS NOT NULL THEN
  IF c.id IS NULL THEN
   INSERT INTO public.medical_carry_credits(id,"attendanceId","studentId","entitlementId","episodeId","sourceDecisionId",state,version,"createdAt","updatedAt")
    VALUES(credit_id,a.id,q."studentId",q."entitlementId",q."episodeId",decision_id,'AVAILABLE',1,saved,saved);
  ELSE
   UPDATE public.medical_carry_credits SET "episodeId"=q."episodeId","sourceDecisionId"=decision_id,state='AVAILABLE',version=credit_version,"updatedAt"=saved WHERE id=credit_id;
  END IF;
  INSERT INTO public.medical_credit_revisions(id,"creditId","attendanceId","studentId","entitlementId","episodeId","sourceDecisionId",version,action,"operationId","actorId","createdAt")
   VALUES(revision_id,credit_id,a.id,q."studentId",q."entitlementId",q."episodeId",decision_id,credit_version,'EARN',p_operation,actor,saved);
 END IF;
 RETURN jsonb_build_object('outcome','OK','replayed',false,'payload',receipt);
END $fn$;
CREATE FUNCTION public.oak_absence_decision_operation(p_operation UUID) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID; receipt JSONB;
BEGIN
 actor:=public.oak_current_user_id(); IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501'; END IF;
 SELECT o.receipt INTO receipt FROM public.absence_operations o WHERE o."operationId"=p_operation AND o."actorId"=actor AND o.kind='DECIDE';
 IF receipt IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 RETURN jsonb_build_object('outcome','OK','replayed',true,'payload',receipt);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_absence_admin_summary(public.absence_requests),public.oak_absence_admin_queue(TEXT,UUID,TIMESTAMPTZ,INTEGER),public.oak_absence_admin_detail(UUID,UUID,INTEGER),public.oak_absence_decide(UUID,UUID,INTEGER,INTEGER,TEXT,TEXT,TEXT),public.oak_absence_decision_operation(UUID) FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_absence_admin_summary(public.absence_requests),public.oak_absence_admin_queue(TEXT,UUID,TIMESTAMPTZ,INTEGER),public.oak_absence_admin_detail(UUID,UUID,INTEGER),public.oak_absence_decide(UUID,UUID,INTEGER,INTEGER,TEXT,TEXT,TEXT),public.oak_absence_decision_operation(UUID) FROM %I',r); END IF;
 END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION public.oak_absence_admin_queue(TEXT,UUID,TIMESTAMPTZ,INTEGER),public.oak_absence_admin_detail(UUID,UUID,INTEGER),public.oak_absence_decide(UUID,UUID,INTEGER,INTEGER,TEXT,TEXT,TEXT),public.oak_absence_decision_operation(UUID) TO oak_runtime;
RESET ROLE; REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
COMMIT;
