-- Available-only preview filters eligibility before bounded UUID pagination.
-- Legacy all-match preview stays unchanged for explicit diagnostics.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
CREATE FUNCTION public.oak_schedule_available(p_session UUID,p_cursor UUID,p_limit INTEGER,p_search TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE s public.group_training_sessions; actor UUID:=public.oak_current_user_id(); checked TIMESTAMPTZ:=clock_timestamp();
 rows JSONB; next_id UUID;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR (p_search IS NOT NULL AND char_length(btrim(p_search)) NOT BETWEEN 1 AND 80) THEN RAISE EXCEPTION 'Invalid query' USING ERRCODE='22023'; END IF;
 SELECT x.* INTO s FROM public.group_training_sessions x WHERE x.id=p_session;
 IF s.id IS NULL THEN RAISE EXCEPTION 'Session unavailable' USING ERRCODE='42501'; END IF;
 IF s.state NOT IN('DRAFT','PUBLISHED') OR s."startsAt"<=checked THEN RETURN jsonb_build_object('items','[]'::jsonb,'nextCursor',NULL); END IF;
 IF p_cursor IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.users u JOIN public.student_enrollments e ON e."userId"=u.id WHERE u.id=p_cursor) THEN RAISE EXCEPTION 'Invalid cursor' USING ERRCODE='22023'; END IF;
 WITH matched AS MATERIALIZED (
  SELECT u.id,u."displayName",public.oak_schedule_candidate(u.id,s."startsAt",s."endsAt",s."ageBandId",s."studentType",s.program,s.id,checked) AS eligibility
  FROM public.users u JOIN public.student_enrollments e ON e."userId"=u.id
  LEFT JOIN public.student_profiles p ON p."applicationId"=e."applicationId"
  WHERE u.role='STUDENT' AND (p_cursor IS NULL OR u.id>p_cursor)
   AND (p_search IS NULL OR strpos(lower(coalesce(u."displayName",'')),lower(btrim(p_search)))>0
    OR strpos(lower(concat_ws(' ',p."firstName",p.surname)),lower(btrim(p_search)))>0)
 ), candidates AS (
  SELECT * FROM matched WHERE (eligibility->>'eligible')::boolean
  ORDER BY id LIMIT p_limit+1
 ) SELECT coalesce(jsonb_agg(jsonb_build_object('studentId',id,'studentName',"displayName",'eligible',(eligibility->>'eligible')::boolean,
  'reason',eligibility->>'reason') ORDER BY id),'[]'::jsonb) INTO rows FROM candidates;
 IF jsonb_array_length(rows)>p_limit THEN
  next_id:=(rows->(p_limit-1)->>'studentId')::uuid; rows:=rows-p_limit;
 END IF;
 RETURN jsonb_build_object('items',rows,'nextCursor',next_id);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_schedule_available(UUID,UUID,INTEGER,TEXT) FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_schedule_available(UUID,UUID,INTEGER,TEXT) FROM %I',r); END IF;
 END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION public.oak_schedule_available(UUID,UUID,INTEGER,TEXT) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
COMMIT;
