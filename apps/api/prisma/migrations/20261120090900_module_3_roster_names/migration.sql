-- Admin-only roster names use the scheduling owner's existing scoped user projection.
BEGIN;
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
CREATE OR REPLACE FUNCTION public.oak_module_3_schedule_read(p_own BOOLEAN,p_from TIMESTAMPTZ,p_to TIMESTAMPTZ,p_cursor UUID,p_limit INTEGER,p_target UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); is_admin BOOLEAN; items JSONB; next_id UUID;
BEGIN
 SELECT role='ADMIN' INTO is_admin FROM public.users WHERE id=actor;
 IF actor IS NULL OR p_own IS NULL OR (p_own AND NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT'))
  OR (NOT p_own AND is_admin IS DISTINCT FROM true) THEN RAISE EXCEPTION 'Authorized session required' USING ERRCODE='42501'; END IF;
 IF p_from IS NULL OR p_to IS NULL OR NOT isfinite(p_from) OR NOT isfinite(p_to) OR p_to<=p_from OR p_to-p_from>INTERVAL '42 days'
  OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 IF p_cursor IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.module_3_sessions s WHERE s.id=p_cursor
  AND s.starts_at>=p_from AND s.starts_at<p_to AND (NOT p_own OR (s.published_at IS NOT NULL AND EXISTS(
   SELECT 1 FROM public.module_3_session_members m WHERE m.session_id=s.id AND m.student_id=actor)))) THEN
  RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 WITH selected AS (
  SELECT s.* FROM public.module_3_sessions s WHERE s.starts_at>=p_from AND s.starts_at<p_to
   AND (p_target IS NULL OR s.id=p_target) AND (p_cursor IS NULL OR s.id>p_cursor)
   AND (NOT p_own OR (s.published_at IS NOT NULL AND EXISTS(SELECT 1 FROM public.module_3_session_members m WHERE m.session_id=s.id AND m.student_id=actor)))
   ORDER BY s.id LIMIT p_limit+1
 ), visible AS (SELECT * FROM selected ORDER BY id LIMIT p_limit)
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',s.id,'version',s.version,'status',s.state,
  'startsAt',to_char(s.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'endsAt',to_char(s.ends_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'coachId',s.coach_id,'areaId',s.area_id,'ageBandId',s.age_band_id,'capacity',s.capacity,
  'coachName',s.display_snapshot->>'coachName','areaName',s.display_snapshot->>'areaName','cancellationReason',s.cancellation_reason,
  'membership',CASE WHEN p_own THEN (SELECT m.state FROM public.module_3_session_members m WHERE m.session_id=s.id AND m.student_id=actor) END,
  'roster',CASE WHEN p_own THEN NULL ELSE coalesce((SELECT jsonb_agg(jsonb_build_object('applicationId',m.application_id,'studentId',m.student_id,'studentName',(SELECT u."displayName" FROM public.users u WHERE u.id=m.student_id)) ORDER BY m.student_id)
   FROM public.module_3_session_members m WHERE m.session_id=s.id AND m.state='ACTIVE'),'[]'::jsonb) END) ORDER BY s.id),'[]'::jsonb),
  CASE WHEN (SELECT count(*) FROM selected)>p_limit THEN (SELECT id FROM visible ORDER BY id DESC LIMIT 1) END INTO items,next_id FROM visible s;
 RETURN jsonb_build_object('outcome','OK','page',jsonb_build_object('studentId',CASE WHEN p_own THEN actor END,
  'items',items,'nextCursor',next_id));
END $fn$;

RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
COMMIT;
