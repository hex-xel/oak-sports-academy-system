-- T019: preserve terminal redeemed benefit through audited source corrections.
BEGIN;
SET LOCAL lock_timeout='5s';SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;

CREATE OR REPLACE FUNCTION public.oak_attendance_mark(p_session UUID,p_payload JSONB)
RETURNS TABLE(outcome TEXT,receipt JSONB)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); operation UUID; source_version INTEGER; checked TIMESTAMPTZ(3);
 s public.group_training_sessions; a public.session_assignments; g public.package_entitlements;
 current_mark public.attendance_records; prior public.attendance_operations; credit public.medical_carry_credits;
 item JSONB; stage JSONB; normalized JSONB; choices JSONB:='[]'; work JSONB:='[]'; result JSONB; outputs JSONB:='[]';
 student UUID; assignment UUID; expected INTEGER; mark_value TEXT; why TEXT; digest TEXT; before_mark TEXT;
 record_id UUID; revision_id UUID; entry_id UUID; episode UUID; credit_revision UUID; delta INTEGER; used INTEGER; total INTEGER; reserved INTEGER;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_session IS NULL OR p_payload IS NULL OR jsonb_typeof(p_payload)<>'object' OR octet_length(p_payload::text)>16384 OR
  p_payload-ARRAY['operationId','expectedSessionVersion','confirmed','changes']<>'{}'::jsonb OR
  jsonb_typeof(p_payload->'operationId') IS DISTINCT FROM 'string' OR (p_payload->>'operationId')!~*'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR
  jsonb_typeof(p_payload->'expectedSessionVersion') IS DISTINCT FROM 'number' OR (p_payload->>'expectedSessionVersion')!~'^[1-9][0-9]{0,9}$' OR
  (p_payload->>'expectedSessionVersion')::numeric>2147483647 OR p_payload->'confirmed' IS DISTINCT FROM 'true'::jsonb OR
  jsonb_typeof(p_payload->'changes') IS DISTINCT FROM 'array' THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 IF jsonb_array_length(p_payload->'changes') NOT BETWEEN 1 AND 10 THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 operation:=(p_payload->>'operationId')::uuid; source_version:=(p_payload->>'expectedSessionVersion')::integer;
 FOR item IN SELECT value FROM jsonb_array_elements(p_payload->'changes') LOOP
  IF jsonb_typeof(item)<>'object' OR item-ARRAY['assignmentId','expectedAttendanceVersion','mark','correctionReason']<>'{}'::jsonb OR
   jsonb_typeof(item->'assignmentId') IS DISTINCT FROM 'string' OR (item->>'assignmentId')!~*'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR
   jsonb_typeof(item->'expectedAttendanceVersion') IS DISTINCT FROM 'number' OR (item->>'expectedAttendanceVersion')!~'^(0|[1-9][0-9]{0,9})$' OR
   (item->>'expectedAttendanceVersion')::numeric>2147483646 OR jsonb_typeof(item->'mark') IS DISTINCT FROM 'string' OR
   (item->>'mark') NOT IN('Unmarked','Present','Absent') THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
  expected:=(item->>'expectedAttendanceVersion')::integer; why:=NULL;
  IF item?'correctionReason' THEN
   IF jsonb_typeof(item->'correctionReason') IS DISTINCT FROM 'string' THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
   why:=btrim(item->>'correctionReason');
   IF char_length(why) NOT BETWEEN 1 AND 300 THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
  END IF;
  IF (expected>0 AND why IS NULL) OR (expected=0 AND item->>'mark'='Unmarked') THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
  choices:=choices||jsonb_build_array(jsonb_build_object('assignmentId',(item->>'assignmentId')::uuid,'expectedAttendanceVersion',expected,'mark',item->>'mark','correctionReason',why));
 END LOOP;
 IF (SELECT count(DISTINCT value->>'assignmentId') FROM jsonb_array_elements(choices))<>jsonb_array_length(choices) THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 SELECT jsonb_agg(value ORDER BY value->>'assignmentId') INTO choices FROM jsonb_array_elements(choices);
 normalized:=jsonb_build_object('sessionId',p_session,'version',source_version,'confirmed',true,'changes',choices);
 digest:=encode(sha256(convert_to(normalized::text,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 PERFORM 1 FROM public.users WHERE id=actor AND role='ADMIN' FOR SHARE;
 IF NOT FOUND OR public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT * INTO prior FROM public.attendance_operations WHERE "operationId"=operation;
 IF prior."operationId" IS NOT NULL THEN
  IF prior."actorId"=actor AND prior."sessionId"=p_session AND prior."requestHash"=digest THEN RETURN QUERY SELECT 'OK'::text,prior.receipt;
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; END IF;
  RETURN;
 END IF;
 -- Academy gate is held; sorted Student gates precede source row locks.
 FOR student IN SELECT DISTINCT x."studentId" FROM public.session_assignments x
  WHERE x."sessionId"=p_session AND x.id IN(SELECT (value->>'assignmentId')::uuid FROM jsonb_array_elements(choices)) ORDER BY x."studentId" LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||student::text,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('oak.enrollment:'||student::text,0));
 END LOOP;
 SELECT * INTO s FROM public.group_training_sessions WHERE id=p_session FOR UPDATE;
 IF s.id IS NULL OR s.state<>'PUBLISHED' OR s."publishedAt" IS NULL OR s.version<>source_version THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 checked:=clock_timestamp();
 IF s."startsAt">checked THEN RETURN QUERY SELECT 'NOT_STARTED'::text,NULL::jsonb; RETURN; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(choices) LOOP
  assignment:=(item->>'assignmentId')::uuid; expected:=(item->>'expectedAttendanceVersion')::integer; mark_value:=upper(item->>'mark');
  SELECT * INTO a FROM public.session_assignments WHERE id=assignment FOR UPDATE;
  IF a.id IS NULL OR a."sessionId"<>s.id OR a.state<>'ACTIVE' OR a."publishedAt" IS NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  SELECT * INTO g FROM public.package_entitlements WHERE id=a."entitlementId" AND "userId"=a."studentId" FOR UPDATE;
  IF g.id IS NULL OR s."startsAt"<g."startsAt" OR s."endsAt">g."endsAt" OR NOT EXISTS(
   SELECT 1 FROM public.student_enrollments e JOIN public.enrollment_payments p ON p.id=e."paymentId" AND p."userId"=e."userId"
   WHERE e.id=g."enrollmentId" AND e."userId"=g."userId" AND p.status='CONFIRMED') THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  SELECT * INTO current_mark FROM public.attendance_records WHERE "assignmentId"=a.id FOR UPDATE;
  before_mark:=coalesce(current_mark.mark,'UNMARKED');
  IF coalesce(current_mark.version,0)<>expected OR before_mark=mark_value OR
   coalesce(current_mark.debit,0)<>(SELECT coalesce(sum(e.delta),0) FROM public.package_session_entries e WHERE e."attendanceId"=current_mark.id) OR
   coalesce(current_mark.version,0)<>(SELECT coalesce(max(r.version),0) FROM public.attendance_revisions r WHERE r."attendanceId"=current_mark.id) OR
   g."usedSessions"<>(SELECT coalesce(sum(e.delta),0) FROM public.package_session_entries e WHERE e."entitlementId"=g.id) THEN
   RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN;
  END IF;
  delta:=(CASE WHEN mark_value='UNMARKED' THEN 0 ELSE 1 END)-coalesce(current_mark.debit,0);
  IF g."usedSessions"+delta NOT BETWEEN 0 AND g."totalSessions" THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  work:=work||jsonb_build_array(item||jsonb_build_object('studentId',a."studentId",'entitlementId',g.id,'oldMark',before_mark,
   'oldDebit',coalesce(current_mark.debit,0),'recordId',coalesce(current_mark.id,gen_random_uuid()),'delta',delta,
   'episodeId',CASE WHEN mark_value='ABSENT' THEN coalesce(current_mark."absenceEpisodeId",gen_random_uuid()) ELSE NULL END));
 END LOOP;
 -- All expected/source checks precede the first write; any later exception aborts the transaction.
 FOR stage IN SELECT value FROM jsonb_array_elements(work) LOOP
  record_id:=(stage->>'recordId')::uuid; episode:=(stage->>'episodeId')::uuid; expected:=(stage->>'expectedAttendanceVersion')::integer;
  mark_value:=upper(stage->>'mark'); delta:=(stage->>'delta')::integer; revision_id:=gen_random_uuid(); entry_id:=gen_random_uuid(); credit_revision:=NULL;
  IF expected=0 THEN
   INSERT INTO public.attendance_records(id,"assignmentId","studentId","sessionId","entitlementId",mark,debit,version,"absenceEpisodeId","updatedById","updatedAt")
   VALUES(record_id,(stage->>'assignmentId')::uuid,(stage->>'studentId')::uuid,s.id,(stage->>'entitlementId')::uuid,mark_value,1,1,episode,actor,checked);
  ELSE
   UPDATE public.attendance_records SET mark=mark_value,debit=CASE WHEN mark_value='UNMARKED' THEN 0 ELSE 1 END,
    version=expected+1,"absenceEpisodeId"=episode,"updatedById"=actor,"updatedAt"=checked WHERE id=record_id;
  END IF;
  INSERT INTO public.attendance_revisions(id,"attendanceId","entitlementId","studentId",version,"oldMark","newMark","oldDebit","newDebit","actorId","operationId","correctionReason","createdAt")
  VALUES(revision_id,record_id,(stage->>'entitlementId')::uuid,(stage->>'studentId')::uuid,expected+1,stage->>'oldMark',mark_value,
   (stage->>'oldDebit')::integer,CASE WHEN mark_value='UNMARKED' THEN 0 ELSE 1 END,actor,operation,stage->>'correctionReason',checked);
  INSERT INTO public.package_session_entries(id,"revisionId","attendanceId","entitlementId","studentId",delta,"resultingDebit","createdAt")
  VALUES(entry_id,revision_id,record_id,(stage->>'entitlementId')::uuid,(stage->>'studentId')::uuid,delta,CASE WHEN mark_value='UNMARKED' THEN 0 ELSE 1 END,checked);
  UPDATE public.package_entitlements SET "usedSessions"="usedSessions"+delta WHERE id=(stage->>'entitlementId')::uuid RETURNING "usedSessions","totalSessions" INTO used,total;
  IF stage->>'oldMark'='ABSENT' AND mark_value<>'ABSENT' THEN
   UPDATE public.absence_requests SET "supersededAt"=checked WHERE "attendanceId"=record_id AND "supersededAt" IS NULL;
   SELECT * INTO credit FROM public.medical_carry_credits WHERE "attendanceId"=record_id FOR UPDATE;
   IF credit.id IS NOT NULL AND credit.state='AVAILABLE' THEN
    credit_revision:=gen_random_uuid();
    UPDATE public.medical_carry_credits SET state='VOID',version=version+1,"updatedAt"=checked WHERE id=credit.id;
    INSERT INTO public.medical_credit_revisions(id,"creditId","attendanceId","studentId","entitlementId","episodeId","sourceDecisionId",version,action,"operationId","actorId","createdAt")
    VALUES(credit_revision,credit.id,record_id,credit."studentId",credit."entitlementId",credit."episodeId",credit."sourceDecisionId",credit.version+1,'VOID',operation,actor,checked);
   END IF;
  END IF;
  SELECT count(*)::integer INTO reserved FROM public.session_assignments x JOIN public.group_training_sessions y ON y.id=x."sessionId"
   WHERE x."entitlementId"=(stage->>'entitlementId')::uuid AND x.state='ACTIVE' AND
    (y.state='PUBLISHED' OR (y.state='DRAFT' AND y."startsAt">checked)) AND NOT EXISTS(SELECT 1 FROM public.attendance_records r WHERE r."assignmentId"=x.id AND r.debit=1);
  outputs:=outputs||jsonb_build_array(jsonb_build_object('assignmentId',stage->>'assignmentId','attendanceId',record_id,'revisionId',revision_id,'entryId',entry_id,
   'version',expected+1,'mark',stage->>'mark','debitDelta',delta,'balance',jsonb_build_object('totalSessions',total,'usedSessions',used,'remainingSessions',total-used,'unconsumedReservations',reserved),
   'medicalCreditState',(SELECT CASE c.state WHEN 'AVAILABLE' THEN 'Available' WHEN 'REDEEMED' THEN 'Redeemed' ELSE 'Void' END FROM public.medical_carry_credits c WHERE c."attendanceId"=record_id),
   'medicalCreditRevisionId',credit_revision));
 END LOOP;
 result:=jsonb_build_object('operationId',operation,'sessionId',s.id,'sessionVersion',s.version,'changes',outputs);
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 PERFORM public.oak_attendance_audit(s.id,digest);
 INSERT INTO public.attendance_operations("operationId","actorId","sessionId","requestHash",receipt,"createdAt") VALUES(operation,actor,s.id,digest,result,checked);
 RETURN QUERY SELECT 'OK'::text,result;
END $fn$;

CREATE OR REPLACE FUNCTION public.oak_absence_decide(p_request UUID,p_operation UUID,p_request_version INTEGER,p_attendance_version INTEGER,p_decision TEXT,p_reason TEXT,p_hash TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID; q public.absence_requests%ROWTYPE; a public.attendance_records%ROWTYPE; op public.absence_operations%ROWTYPE;
 c public.medical_carry_credits%ROWTYPE; e public.absence_evidence%ROWTYPE; decision_id UUID; credit_id UUID:=NULL; revision_id UUID:=NULL; credit_version INTEGER:=NULL; already_redeemed BOOLEAN:=false; saved TIMESTAMPTZ(3); receipt JSONB;
BEGIN
 actor:=public.oak_current_user_id(); IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501'; END IF;
 IF p_operation IS NULL OR p_request_version IS NULL OR p_request_version<1 OR p_attendance_version IS NULL OR p_attendance_version<1 OR p_decision IS NULL OR p_decision NOT IN('ApproveMedical','Reject') OR
  p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 300 OR btrim(p_reason)<>p_reason OR p_hash IS NULL OR p_hash!~'^[0-9a-f]{64}$' THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 SELECT * INTO q FROM public.absence_requests WHERE id=p_request; IF q.id IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 -- Shared Student gate precedes every source row lock, matching renewal confirmation.
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||q."studentId"::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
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
  already_redeemed:=coalesce(c.state='REDEEMED',false) OR EXISTS(SELECT 1 FROM public.medical_credit_redemptions WHERE "attendanceId"=a.id);
  IF already_redeemed THEN
   -- Original redemption and source version remain immutable; this is a decision only.
   credit_id:=c.id;credit_version:=c.version;
  ELSE
   credit_id:=coalesce(c.id,gen_random_uuid()); revision_id:=gen_random_uuid(); credit_version:=coalesce(c.version,0)+1;
  END IF;
 END IF;
 decision_id:=gen_random_uuid(); saved:=clock_timestamp();
 receipt:=jsonb_build_object('operationId',p_operation,'requestId',q.id,'decisionId',decision_id,'attendanceId',a.id,'attendanceVersion',a.version,'requestVersion',q.version,
  'decision',p_decision,'state',CASE p_decision WHEN 'ApproveMedical' THEN 'Approved' ELSE 'Rejected' END,'creditId',credit_id,'creditRevisionId',revision_id,'creditVersion',credit_version,
  'medicalCreditState',CASE WHEN already_redeemed THEN 'AlreadyRedeemed' WHEN credit_id IS NOT NULL THEN 'Available' ELSE NULL END,'decidedAt',to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
 INSERT INTO public.absence_operations("operationId","actorId",kind,"targetId","requestHash",receipt) VALUES(p_operation,actor,'DECIDE',q.id,p_hash,receipt);
 INSERT INTO public.absence_decisions(id,"requestId","attendanceId","studentId","episodeId","operationId","actorId","expectedAttendanceVersion",decision,reason,"createdAt")
  VALUES(decision_id,q.id,a.id,q."studentId",q."episodeId",p_operation,actor,a.version,CASE p_decision WHEN 'ApproveMedical' THEN 'APPROVE_MEDICAL' ELSE 'REJECT' END,p_reason,saved);
 UPDATE public.absence_requests SET state=CASE p_decision WHEN 'ApproveMedical' THEN 'APPROVED' ELSE 'REJECTED' END WHERE id=q.id;
 IF credit_id IS NOT NULL AND NOT already_redeemed THEN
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

CREATE OR REPLACE FUNCTION public.oak_absence_admin_detail(p_request UUID,p_cursor UUID,p_limit INTEGER)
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
 SELECT CASE state WHEN 'AVAILABLE' THEN 'Available' WHEN 'REDEEMED' THEN 'Redeemed' ELSE 'Void' END INTO credit_state FROM public.medical_carry_credits WHERE "attendanceId"=a.id;
 RETURN jsonb_build_object('outcome','OK','payload',jsonb_build_object('retrievedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'summary',public.oak_absence_admin_summary(q),'request',public.oak_attendance_request_projection(q),'history',items,'nextCursor',next_id,
  'canDecide',q.state='PENDING' AND q."supersededAt" IS NULL AND a.mark='ABSENT' AND a.debit=1 AND a."absenceEpisodeId"=q."episodeId",
  'balance',jsonb_build_object('totalSessions',g."totalSessions",'usedSessions',g."usedSessions",'remainingSessions',g."totalSessions"-g."usedSessions",'unconsumedReservations',reserved),'medicalCreditState',credit_state));
END $fn$;

CREATE OR REPLACE FUNCTION public.oak_attendance_session(p_session UUID)
RETURNS TABLE(outcome TEXT,payload JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); checked TIMESTAMPTZ(3):=clock_timestamp(); s public.group_training_sessions;
 a public.session_assignments; g public.package_entitlements; r public.attendance_records; items JSONB:='[]'; name_value TEXT; reserved INTEGER;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 SELECT * INTO s FROM public.group_training_sessions WHERE id=p_session AND state='PUBLISHED' AND "publishedAt" IS NOT NULL;
 IF s.id IS NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 IF s."startsAt">checked THEN RETURN QUERY SELECT 'NOT_STARTED'::text,NULL::jsonb; RETURN; END IF;
 FOR a IN SELECT x.* FROM public.session_assignments x WHERE x."sessionId"=s.id AND x.state='ACTIVE' AND x."publishedAt" IS NOT NULL ORDER BY x.id LIMIT 11 LOOP
  IF jsonb_array_length(items)=10 THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  SELECT * INTO g FROM public.package_entitlements WHERE id=a."entitlementId" AND "userId"=a."studentId";
  IF g.id IS NULL OR s."startsAt"<g."startsAt" OR s."endsAt">g."endsAt" OR NOT EXISTS(
   SELECT 1 FROM public.student_enrollments e JOIN public.enrollment_payments p ON p.id=e."paymentId" AND p."userId"=e."userId"
   WHERE e.id=g."enrollmentId" AND e."userId"=g."userId" AND p.status='CONFIRMED') THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
  SELECT coalesce(nullif(btrim(concat_ws(' ',p."firstName",p.surname)),''),nullif(btrim(u."displayName"),''),'Student') INTO name_value
   FROM public.users u JOIN public.student_enrollments e ON e."userId"=u.id
   LEFT JOIN public.student_profiles p ON p."applicationId"=e."applicationId" WHERE u.id=a."studentId";
  SELECT * INTO r FROM public.attendance_records WHERE "assignmentId"=a.id;
  SELECT count(*)::integer INTO reserved FROM public.session_assignments x JOIN public.group_training_sessions y ON y.id=x."sessionId"
   WHERE x."entitlementId"=g.id AND x.state='ACTIVE' AND (y.state='PUBLISHED' OR (y.state='DRAFT' AND y."startsAt">checked))
   AND NOT EXISTS(SELECT 1 FROM public.attendance_records z WHERE z."assignmentId"=x.id AND z.debit=1);
  items:=items||jsonb_build_array(jsonb_build_object('assignmentId',a.id,'studentId',a."studentId",'studentName',name_value,'entitlementId',g.id,
   'attendanceId',r.id,'attendanceVersion',coalesce(r.version,0),'mark',CASE WHEN r.mark='PRESENT' THEN 'Present' WHEN r.mark='ABSENT' THEN 'Absent' ELSE 'Unmarked' END,
   'balance',jsonb_build_object('totalSessions',g."totalSessions",'usedSessions',g."usedSessions",'remainingSessions',g."totalSessions"-g."usedSessions",'unconsumedReservations',reserved),
   'medicalCreditState',(SELECT CASE c.state WHEN 'AVAILABLE' THEN 'Available' WHEN 'REDEEMED' THEN 'Redeemed' ELSE 'Void' END FROM public.medical_carry_credits c WHERE c."attendanceId"=r.id)));
 END LOOP;
 RETURN QUERY SELECT 'OK'::text,jsonb_build_object('retrievedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'session',public.oak_attendance_session_summary(s,checked),'roster',items);
END $fn$;

CREATE OR REPLACE FUNCTION public.oak_attendance_own_rows(p_student UUID,p_from DATE,p_to DATE,p_now TIMESTAMPTZ)
RETURNS TABLE(assignment_id UUID,session_id UUID,starts_at TIMESTAMPTZ,mark_value TEXT,payload JSONB)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT a.id,s.id,s."startsAt",CASE r.mark WHEN 'PRESENT' THEN 'present' WHEN 'ABSENT' THEN 'absent' ELSE 'unmarked' END,
  jsonb_build_object('assignmentId',a.id,'sessionId',s.id,
   'startsAt',to_char(s."startsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'endsAt',to_char(s."endsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'timezone','Asia/Manila',
   'trainingKind',CASE s."studentType" WHEN 'NEW_WHITE_BELT' THEN 'module-1-group' ELSE 'experienced-group' END,
   'program',s.program,'coachName',s."displaySnapshot"->>'coachName','areaName',s."displaySnapshot"->>'areaName',
   'attendanceId',r.id,'attendanceVersion',coalesce(r.version,0),
   'mark',CASE r.mark WHEN 'PRESENT' THEN 'Present' WHEN 'ABSENT' THEN 'Absent' ELSE 'Unmarked' END,
   'request',(SELECT jsonb_build_object('id',q.id,'version',q.version,
     'state',CASE q.state WHEN 'PENDING' THEN 'Pending' WHEN 'APPROVED' THEN 'Approved' ELSE 'Rejected' END)
    FROM public.absence_requests q WHERE q."studentId"=p_student AND q."attendanceId"=r.id
     AND q."episodeId"=r."absenceEpisodeId" AND q."supersededAt" IS NULL ORDER BY q.version DESC,q.id DESC LIMIT 1),
   'previousRequestId',(SELECT old.id FROM public.absence_requests old WHERE old."studentId"=p_student AND old."attendanceId"=r.id AND old."supersededAt" IS NOT NULL ORDER BY old."createdAt" DESC,old.id DESC LIMIT 1),
   'medicalCreditState',(SELECT CASE c.state WHEN 'AVAILABLE' THEN 'Available' WHEN 'REDEEMED' THEN 'Redeemed' ELSE 'Void' END
     FROM public.medical_carry_credits c WHERE c."attendanceId"=r.id AND c."studentId"=p_student))
 FROM public.session_assignments a JOIN public.group_training_sessions s ON s.id=a."sessionId"
 JOIN public.package_entitlements g ON g.id=a."entitlementId" AND g."userId"=a."studentId"
 JOIN public.student_enrollments e ON e.id=g."enrollmentId" AND e."userId"=g."userId"
 JOIN public.enrollment_payments p ON p.id=e."paymentId" AND p."userId"=e."userId" AND p.status='CONFIRMED'
 LEFT JOIN public.attendance_records r ON r."assignmentId"=a.id AND r."studentId"=p_student
 WHERE a."studentId"=p_student AND a.state='ACTIVE' AND a."publishedAt" IS NOT NULL
  AND s.state='PUBLISHED' AND s."publishedAt" IS NOT NULL AND s."startsAt"<=p_now
  AND s."startsAt">=p_from::timestamp AT TIME ZONE 'Asia/Manila'
  AND s."startsAt"<(p_to+1)::timestamp AT TIME ZONE 'Asia/Manila'
  AND s."startsAt">=g."startsAt" AND s."endsAt"<=g."endsAt"
$fn$;

CREATE OR REPLACE FUNCTION public.oak_attendance_student_request(p_request UUID,p_cursor UUID,p_limit INTEGER)
RETURNS TABLE(outcome TEXT,payload JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); checked TIMESTAMPTZ(3):=clock_timestamp(); q public.absence_requests;
 r public.attendance_records; anchor public.absence_requests; item public.absence_requests; items JSONB:='[]'; last_id UUID; next_value UUID:=NULL;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF p_request IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 SELECT * INTO q FROM public.absence_requests WHERE id=p_request AND "studentId"=actor;
 IF q.id IS NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 SELECT * INTO r FROM public.attendance_records WHERE id=q."attendanceId" AND "studentId"=actor;
 IF r.id IS NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 IF p_cursor IS NOT NULL THEN
  SELECT * INTO anchor FROM public.absence_requests WHERE id=p_cursor AND "studentId"=actor AND "attendanceId"=q."attendanceId" AND "episodeId"=q."episodeId";
  IF anchor.id IS NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 END IF;
 FOR item IN SELECT * FROM public.absence_requests x WHERE x."studentId"=actor AND x."attendanceId"=q."attendanceId" AND x."episodeId"=q."episodeId"
  AND (p_cursor IS NULL OR (x.version,x.id)<(anchor.version,anchor.id)) ORDER BY x.version DESC,x.id DESC LIMIT p_limit+1 LOOP
  IF jsonb_array_length(items)=p_limit THEN next_value:=last_id; EXIT; END IF;
  items:=items||jsonb_build_array(public.oak_attendance_request_projection(item)); last_id:=item.id;
 END LOOP;
 RETURN QUERY SELECT 'OK'::text,jsonb_build_object('studentId',actor,'retrievedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'attendanceId',r.id,'attendanceVersion',r.version,'mark',CASE r.mark WHEN 'PRESENT' THEN 'Present' WHEN 'ABSENT' THEN 'Absent' ELSE 'Unmarked' END,
  'medicalCreditState',(SELECT CASE c.state WHEN 'AVAILABLE' THEN 'Available' WHEN 'REDEEMED' THEN 'Redeemed' ELSE 'Void' END FROM public.medical_carry_credits c WHERE c."attendanceId"=r.id AND c."studentId"=actor),
  'request',public.oak_attendance_request_projection(q),'history',items,'nextCursor',next_value);
END $fn$;

-- Replacement preserves owners and existing private/runtime/platform ACLs.
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
COMMIT;
