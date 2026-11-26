-- Same-episode resubmission preserves old rows without setting supersededAt.
-- A newer version makes its earlier decision historical, even before the next review.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;
CREATE OR REPLACE FUNCTION public.oak_attendance_student_notifications(p_cursor UUID,p_limit INTEGER)
RETURNS TABLE(outcome TEXT,payload JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); anchor public.absence_decisions;
 checked TIMESTAMPTZ(3):=statement_timestamp(); items JSONB; next_id UUID;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::jsonb; RETURN; END IF;
 IF p_cursor IS NOT NULL THEN
  SELECT * INTO anchor FROM public.absence_decisions WHERE id=p_cursor AND "studentId"=actor;
  IF anchor.id IS NULL THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::jsonb; RETURN; END IF;
 END IF;
 WITH selected AS (
  SELECT d.*,s."startsAt",s."studentType",s.program,
   (q."supersededAt" IS NOT NULL OR r."absenceEpisodeId" IS DISTINCT FROM d."episodeId" OR r.mark<>'ABSENT' OR EXISTS(
    SELECT 1 FROM public.absence_requests newer WHERE newer."studentId"=actor
     AND newer."attendanceId"=q."attendanceId" AND newer."episodeId"=q."episodeId"
     AND newer.version>q.version)) AS historical
  FROM public.absence_decisions d
  JOIN public.absence_requests q ON q.id=d."requestId" AND q."studentId"=actor
  JOIN public.attendance_records r ON r.id=d."attendanceId" AND r."studentId"=actor
  JOIN public.group_training_sessions s ON s.id=r."sessionId"
  WHERE d."studentId"=actor AND (p_cursor IS NULL OR (d."createdAt",d.id)<(anchor."createdAt",anchor.id))
  ORDER BY d."createdAt" DESC,d.id DESC LIMIT p_limit+1
 ), visible AS (SELECT * FROM selected ORDER BY "createdAt" DESC,id DESC LIMIT p_limit)
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'requestId',"requestId",'attendanceId',"attendanceId",
  'createdAt',to_char("createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'startsAt',to_char("startsAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'trainingKind',CASE "studentType" WHEN 'NEW_WHITE_BELT' THEN 'module-1-group' ELSE 'experienced-group' END,
  'program',program,'decision',CASE decision WHEN 'APPROVE_MEDICAL' THEN 'ApproveMedical' ELSE 'Reject' END,
  'reason',reason,'historical',historical)
  ORDER BY "createdAt" DESC,id DESC),'[]'::jsonb),
  CASE WHEN (SELECT count(*) FROM selected)>p_limit THEN
   (SELECT id FROM visible ORDER BY "createdAt",id LIMIT 1) ELSE NULL END
 INTO items,next_id FROM visible;
 RETURN QUERY SELECT 'OK'::text,jsonb_build_object('studentId',actor,
  'retrievedAt',to_char(checked AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'items',items,'nextCursor',next_id);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_attendance_student_notifications(UUID,INTEGER) FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE principal TEXT; BEGIN
 FOREACH principal IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=principal) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_attendance_student_notifications(UUID,INTEGER) FROM %I',principal);
  END IF;
 END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION public.oak_attendance_student_notifications(UUID,INTEGER) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
COMMIT;
