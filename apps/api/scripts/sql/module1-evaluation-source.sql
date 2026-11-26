-- Synthetic history for one new identity only; attendance uses the actual audited writer.
DECLARE
 member jsonb:=data->'students'->0; coach public.scheduling_coaches; area public.training_areas; band public.scheduling_age_bands;
 starts timestamptz(3); ends timestamptz(3); session_id uuid; assignment_id uuid; day_offset integer; created integer:=0;
 session_hash text:=encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex'); marked record;
BEGIN
 SELECT * INTO coach FROM public.scheduling_coaches WHERE active ORDER BY id LIMIT 1;
 SELECT * INTO area FROM public.training_areas WHERE active ORDER BY id LIMIT 1;
 SELECT * INTO band FROM public.scheduling_age_bands WHERE "minAge"<=20 AND ("maxAge" IS NULL OR "maxAge">=20)
 ORDER BY "policyVersion" DESC,id LIMIT 1;
 IF coach.id IS NULL OR area.id IS NULL OR band.id IS NULL THEN RAISE EXCEPTION 'Active coach, area and Adult age band required'; END IF;
 PERFORM public.oak_create_session(actor,session_hash,NULL,NULL);
 PERFORM public.oak_set_session_context(session_hash);
 FOR day_offset IN 2..23 LOOP
  starts:=(((saved AT TIME ZONE 'Asia/Manila')::date+day_offset)+TIME '09:00') AT TIME ZONE 'Asia/Manila';
  ends:=starts+INTERVAL '90 minutes';
  IF extract(isodow FROM starts AT TIME ZONE 'Asia/Manila')>5 OR ends>=statement_timestamp()
   OR EXISTS(SELECT 1 FROM public.group_training_sessions s WHERE s.state<>'CANCELLED' AND s."startsAt"<ends AND starts<s."endsAt")
   OR EXISTS(SELECT 1 FROM public.trial_slots s WHERE s.active AND s.starts_at<ends AND starts<s.ends_at)
   OR EXISTS(SELECT 1 FROM public.trial_assessments s WHERE s."startsAt"<ends AND starts<s."endsAt")
   OR EXISTS(SELECT 1 FROM public.module_3_sessions s WHERE s.state<>'CANCELLED' AND s.starts_at<ends AND starts<s.ends_at)
  THEN CONTINUE; END IF;
  session_id:=gen_random_uuid();assignment_id:=gen_random_uuid();
  INSERT INTO public.group_training_sessions(id,"ageBandId","ageBandVersion","coachId","areaId","studentType",module,
   "startsAt","endsAt",capacity,state,version,"displaySnapshot","publishedAt","createdById","updatedById","createdAt","updatedAt")
  VALUES(session_id,band.id,band."policyVersion",coach.id,area.id,'NEW_WHITE_BELT',1,starts,ends,10,'PUBLISHED',1,
   jsonb_build_object('coachName',coach."displayName",'areaName',area."displayName"),saved,actor,actor,saved,saved);
  INSERT INTO public.session_assignments(id,"sessionId","studentId","entitlementId","eligibilitySnapshot","publishedAt","createdById","createdAt","updatedAt")
  VALUES(assignment_id,session_id,(member->>'id')::uuid,(member->>'entitlementId')::uuid,'{}',saved,actor,saved,saved);
  EXECUTE 'SET LOCAL ROLE oak_attendance_owner';
  SELECT * INTO marked FROM public.oak_attendance_mark(session_id,jsonb_build_object('operationId',gen_random_uuid(),
   'expectedSessionVersion',1,'confirmed',true,'changes',jsonb_build_array(jsonb_build_object('assignmentId',assignment_id,'expectedAttendanceVersion',0,'mark','Present'))));
  EXECUTE 'RESET ROLE';
  IF marked.outcome<>'OK' THEN RAISE EXCEPTION 'Synthetic attendance refused: %',marked.outcome; END IF;
  created:=created+1;EXIT WHEN created=10;
 END LOOP;
 EXECUTE 'SET LOCAL ROLE oak_enrollment_owner';
 IF created<>10 OR jsonb_array_length(public.oak_module_checklist_evidence((member->>'id')::uuid,1))<>10 THEN
  RAISE EXCEPTION 'Ten qualifying historical intervals unavailable; no fixture changes committed'; END IF;
 EXECUTE 'RESET ROLE';
 UPDATE public.sessions SET "revokedAt"=clock_timestamp() WHERE "tokenHash"=session_hash;
END;
