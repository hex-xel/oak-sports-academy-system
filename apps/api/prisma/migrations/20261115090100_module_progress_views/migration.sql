-- T011: bounded Admin paid-Student picker and own note-free module display.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT SELECT("applicationId","firstName",surname) ON public.student_profiles TO oak_enrollment_owner;
CREATE POLICY module_admin_profile_names ON public.student_profiles FOR SELECT TO oak_enrollment_owner
 USING(EXISTS(SELECT 1 FROM public.users WHERE id=public.oak_current_user_id() AND role='ADMIN'));
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_students(p_cursor UUID,p_limit INTEGER,p_search TEXT) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); rows JSONB; next_id UUID;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR (p_search IS NOT NULL AND char_length(btrim(p_search)) NOT BETWEEN 1 AND 80) THEN RAISE EXCEPTION 'Invalid query' USING ERRCODE='22023'; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('studentId',c.id,'studentName',c.name) ORDER BY c.id),'[]'::jsonb) INTO rows FROM (
  SELECT u.id,coalesce(nullif(btrim(concat_ws(' ',p."firstName",p.surname)),''),nullif(u."displayName",''),'Student') AS name
  FROM public.student_enrollments e JOIN public.users u ON u.id=e."userId" AND u.role='STUDENT'
  JOIN public.registration_applications a ON a.id=e."applicationId" AND a."studentType"='NEW_WHITE_BELT' AND a.stage='SUBMITTED' AND a.status IN('APPROVED','ENROLLED')
  JOIN public.enrollment_payments pay ON pay.id=e."paymentId" AND pay."userId"=u.id AND pay.status='CONFIRMED'
  LEFT JOIN public.student_profiles p ON p."applicationId"=e."applicationId"
  WHERE (p_cursor IS NULL OR u.id>p_cursor) AND (p_search IS NULL OR strpos(lower(concat_ws(' ',u."displayName",p."firstName",p.surname)),lower(btrim(p_search)))>0)
  ORDER BY u.id LIMIT p_limit+1
 ) c;
 IF jsonb_array_length(rows)>p_limit THEN next_id:=(rows->(p_limit-1)->>'studentId')::uuid; rows:=rows-p_limit; END IF;
 RETURN jsonb_build_object('items',rows,'cursor',next_id);
END $fn$;
CREATE FUNCTION public.oak_module_self(p_cursor UUID,p_limit INTEGER) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); summary JSONB; rows JSONB:='[]'; anchor public.module_progress_revisions; next_id UUID;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN RAISE EXCEPTION 'Invalid query' USING ERRCODE='22023'; END IF;
 summary:=public.oak_module_summary(actor);
 IF p_cursor IS NOT NULL THEN
  SELECT * INTO anchor FROM public.module_progress_revisions WHERE id=p_cursor AND "userId"=actor AND "enrollmentId"=(summary->>'enrollmentId')::uuid;
  IF anchor.id IS NULL THEN RAISE EXCEPTION 'Invalid cursor' USING ERRCODE='22023'; END IF;
 END IF;
 IF summary IS NOT NULL THEN
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',r.id,'module',r.module,'version',r.version,'action',r.action,
   'recordedAt',to_char(r."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY r."createdAt" DESC,r.id DESC),'[]'::jsonb) INTO rows
  FROM (SELECT * FROM public.module_progress_revisions WHERE "userId"=actor AND "enrollmentId"=(summary->>'enrollmentId')::uuid
   AND (p_cursor IS NULL OR ("createdAt",id)<(anchor."createdAt",anchor.id)) ORDER BY "createdAt" DESC,id DESC LIMIT p_limit+1) r;
  IF jsonb_array_length(rows)>p_limit THEN next_id:=(rows->(p_limit-1)->>'id')::uuid; rows:=rows-p_limit; END IF;
 END IF;
 RETURN jsonb_build_object('studentId',actor,'retrievedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'modules',coalesce((SELECT jsonb_agg(jsonb_build_object('module',v->'module','version',v->'version','state',v->'state','completedAt',v->'completedAt') ORDER BY (v->>'module')::integer)
    FROM jsonb_array_elements(summary->'modules') v),'[]'::jsonb),'history',rows,'nextCursor',next_id);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_students(UUID,INTEGER,TEXT),public.oak_module_self(UUID,INTEGER) FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_students(UUID,INTEGER,TEXT),public.oak_module_self(UUID,INTEGER) FROM %I',r); END IF;
END LOOP; END $acl$;
GRANT EXECUTE ON FUNCTION public.oak_module_students(UUID,INTEGER,TEXT),public.oak_module_self(UUID,INTEGER) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
