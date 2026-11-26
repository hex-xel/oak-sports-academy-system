-- Insert-only synthetic elapsed class; actual absence/medical decisions are exercised through the app.
DECLARE
 session_id UUID:=(data->>'sessionId')::uuid;
 coach public.scheduling_coaches; area public.training_areas; band public.scheduling_age_bands;
 starts TIMESTAMPTZ(3); ends TIMESTAMPTZ(3); found_gap BOOLEAN:=false;
 candidate_day DATE; day_offset INTEGER; member JSONB;
BEGIN
 IF (SELECT count(*) FROM public.scheduling_coaches WHERE active)<>1 THEN
  RAISE EXCEPTION 'Exactly one active academy coach required'; END IF;
 SELECT * INTO coach FROM public.scheduling_coaches WHERE active AND "displayName"='Coach John';
 SELECT * INTO area FROM public.training_areas WHERE active ORDER BY id LIMIT 1;
 SELECT * INTO band FROM public.scheduling_age_bands WHERE "minAge"<=20 AND ("maxAge" IS NULL OR "maxAge">=20)
  ORDER BY "policyVersion" DESC,id LIMIT 1;
 IF coach.id IS NULL OR area.id IS NULL OR band.id IS NULL THEN RAISE EXCEPTION 'Coach John, area and Adult age band required'; END IF;
 FOR day_offset IN 2..18 LOOP
  candidate_day:=(saved AT TIME ZONE 'Asia/Manila')::date+day_offset;
  IF extract(isodow FROM candidate_day) NOT BETWEEN 1 AND 5 THEN CONTINUE; END IF;
  starts:=(candidate_day+TIME '09:00') AT TIME ZONE 'Asia/Manila'; ends:=starts+INTERVAL '90 minutes';
  IF ends>=statement_timestamp() OR EXISTS(SELECT 1 FROM public.group_training_sessions s
   WHERE s.state<>'CANCELLED' AND s."startsAt"<ends AND starts<s."endsAt"
    AND (s."coachId"=coach.id OR s."areaId"=area.id))
   OR EXISTS(SELECT 1 FROM public.trial_assessments t WHERE t."startsAt"<ends AND starts<t."endsAt")
   OR EXISTS(SELECT 1 FROM public.trial_slots t WHERE t.starts_at<ends AND starts<t.ends_at) THEN CONTINUE; END IF;
  found_gap:=true; EXIT;
 END LOOP;
 IF NOT found_gap THEN RAISE EXCEPTION 'No elapsed weekday fixture interval available'; END IF;
 INSERT INTO public.group_training_sessions(id,"ageBandId","ageBandVersion","coachId","areaId","studentType",
  "startsAt","endsAt",capacity,state,version,"displaySnapshot","publishedAt","createdById","updatedById","createdAt","updatedAt")
 VALUES(session_id,band.id,band."policyVersion",coach.id,area.id,'NEW_WHITE_BELT',starts,ends,10,'PUBLISHED',1,
  jsonb_build_object('coachName',coach."displayName",'areaName',area."displayName"),
  saved,actor,actor,saved,saved);
 FOR member IN SELECT value FROM jsonb_array_elements(data->'students') LOOP
  IF NOT EXISTS(SELECT 1 FROM public.package_entitlements g WHERE g.id=(member->>'entitlementId')::uuid
   AND g."userId"=(member->>'id')::uuid AND g."startsAt"<=starts AND ends<=g."endsAt") THEN
   RAISE EXCEPTION 'Dated paid source does not cover fixture class'; END IF;
  INSERT INTO public.session_assignments(id,"sessionId","studentId","entitlementId","eligibilitySnapshot","publishedAt","createdById","createdAt","updatedAt")
  VALUES((member->>'assignmentId')::uuid,session_id,(member->>'id')::uuid,(member->>'entitlementId')::uuid,
   jsonb_build_object('syntheticFixture',true),saved,actor,saved,saved);
 END LOOP;
 RAISE NOTICE 'Created elapsed three-Student synthetic class; no attendance, explanation, credit or notification has been recorded';
END;
