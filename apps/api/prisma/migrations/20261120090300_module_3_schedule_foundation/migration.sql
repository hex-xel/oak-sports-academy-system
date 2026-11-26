-- T016 foundation only: no runtime mutation route or entitlement/session-accounting changes.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
ALTER TABLE public.belt_evaluation_applications ADD CONSTRAINT belt_application_schedule_identity
 UNIQUE(id,student_id,enrollment_id);
CREATE TABLE public.module_3_sessions(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 age_band_id UUID NOT NULL,age_band_version INTEGER NOT NULL,
 coach_id UUID NOT NULL REFERENCES public.scheduling_coaches(id) ON DELETE RESTRICT,
 area_id UUID NOT NULL REFERENCES public.training_areas(id) ON DELETE RESTRICT,
 starts_at TIMESTAMPTZ(3) NOT NULL,ends_at TIMESTAMPTZ(3) NOT NULL,
 capacity INTEGER NOT NULL CHECK(capacity BETWEEN 3 AND 10),
 state TEXT NOT NULL DEFAULT 'DRAFT' CHECK(state IN('DRAFT','PUBLISHED','CANCELLED')),
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
 display_snapshot JSONB NOT NULL,
 published_at TIMESTAMPTZ(3),cancelled_at TIMESTAMPTZ(3),cancellation_reason VARCHAR(300),
 created_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 updated_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(age_band_id,age_band_version) REFERENCES public.scheduling_age_bands(id,"policyVersion") ON DELETE RESTRICT,
 CONSTRAINT module_3_schedule_interval CHECK(isfinite(starts_at) AND isfinite(ends_at) AND ends_at>starts_at AND mod(extract(epoch FROM ends_at-starts_at),60)=0),
 CONSTRAINT module_3_schedule_display CHECK(coalesce(jsonb_typeof(display_snapshot)='object'
  AND display_snapshot-ARRAY['coachName','areaName']='{}'::jsonb
  AND jsonb_typeof(display_snapshot->'coachName')='string' AND jsonb_typeof(display_snapshot->'areaName')='string'
  AND char_length(display_snapshot->>'coachName') BETWEEN 1 AND 120
  AND char_length(display_snapshot->>'areaName') BETWEEN 1 AND 120,false)),
 CONSTRAINT module_3_schedule_state CHECK(
  (state='DRAFT' AND published_at IS NULL AND cancelled_at IS NULL AND cancellation_reason IS NULL) OR
  (state='PUBLISHED' AND published_at IS NOT NULL AND cancelled_at IS NULL AND cancellation_reason IS NULL) OR
  (state='CANCELLED' AND cancelled_at IS NOT NULL AND cancellation_reason IS NOT NULL
   AND length(btrim(cancellation_reason)) BETWEEN 1 AND 300 AND cancellation_reason=btrim(cancellation_reason)))
);
CREATE INDEX module_3_schedule_range ON public.module_3_sessions(state,starts_at,id);
CREATE INDEX module_3_schedule_coach ON public.module_3_sessions(coach_id,starts_at);
CREATE INDEX module_3_schedule_area ON public.module_3_sessions(area_id,starts_at);
CREATE TABLE public.module_3_session_members(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),session_id UUID NOT NULL REFERENCES public.module_3_sessions(id) ON DELETE RESTRICT,
 application_id UUID NOT NULL,student_id UUID NOT NULL,enrollment_id UUID NOT NULL,
 state TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(state IN('ACTIVE','RELEASED')),
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
 released_at TIMESTAMPTZ(3),release_reason VARCHAR(300),created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(application_id,student_id,enrollment_id) REFERENCES public.belt_evaluation_applications(id,student_id,enrollment_id) ON DELETE RESTRICT,
 UNIQUE(session_id,student_id),UNIQUE(id,session_id,student_id),
 CHECK((state='ACTIVE' AND released_at IS NULL AND release_reason IS NULL) OR
  (state='RELEASED' AND released_at IS NOT NULL AND release_reason IS NOT NULL AND length(btrim(release_reason)) BETWEEN 1 AND 300))
);
CREATE INDEX module_3_members_owner ON public.module_3_session_members(student_id,state,session_id);
CREATE INDEX module_3_members_application ON public.module_3_session_members(application_id);
CREATE TABLE public.module_3_schedule_operations(
 operation_id UUID PRIMARY KEY,actor_id UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 session_id UUID NOT NULL REFERENCES public.module_3_sessions(id) ON DELETE RESTRICT,
 action TEXT NOT NULL CHECK(action IN('SAVE','PUBLISH','CANCEL')),
 request_hash CHAR(64) NOT NULL CHECK(request_hash~'^[0-9a-f]{64}$'),
 receipt JSONB NOT NULL CHECK(jsonb_typeof(receipt)='object' AND octet_length(receipt::text)<=65536),
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX module_3_operations_actor ON public.module_3_schedule_operations(actor_id,created_at);
DO $tables$ DECLARE name TEXT; principal TEXT; BEGIN
 FOREACH name IN ARRAY ARRAY['module_3_sessions','module_3_session_members','module_3_schedule_operations'] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',name);
  EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',name);
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC,oak_runtime',name);
  EXECUTE format('GRANT SELECT,INSERT ON public.%I TO oak_scheduling_owner',name);
  IF name<>'module_3_schedule_operations' THEN EXECUTE format('GRANT UPDATE ON public.%I TO oak_scheduling_owner',name); END IF;
  EXECUTE format('CREATE POLICY module_3_schedule_owner ON public.%I TO oak_scheduling_owner USING(true) WITH CHECK(true)',name);
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
   EXECUTE format('REVOKE ALL ON public.%I FROM %I',name,principal);
  END LOOP;
 END LOOP;
END $tables$;
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
CREATE FUNCTION public.oak_module_3_schedule_roster_guard() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE target UUID; booking public.module_3_sessions; members INTEGER;
BEGIN
 IF TG_TABLE_NAME='module_3_sessions' THEN target:=NEW.id; ELSE target:=coalesce(NEW.session_id,OLD.session_id); END IF;
 SELECT * INTO booking FROM public.module_3_sessions WHERE id=target FOR UPDATE;
 IF booking.id IS NULL THEN RETURN NULL; END IF;
 SELECT count(*) INTO members FROM public.module_3_session_members WHERE session_id=target AND state='ACTIVE';
 IF members>booking.capacity OR (booking.state='PUBLISHED' AND members<3) THEN
  RAISE EXCEPTION 'Module 3 evaluation roster must meet capacity and publication minimum' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_3_schedule_roster_guard() FROM PUBLIC,oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
CREATE CONSTRAINT TRIGGER module_3_session_roster AFTER INSERT OR UPDATE ON public.module_3_sessions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_module_3_schedule_roster_guard();
CREATE CONSTRAINT TRIGGER module_3_member_roster AFTER INSERT OR UPDATE OR DELETE ON public.module_3_session_members
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_module_3_schedule_roster_guard();
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_3_schedule_candidates(p_after UUID,p_limit INTEGER)
RETURNS TABLE("applicationId" UUID,"studentId" UUID,"studentName" TEXT,"reviewedAt" TIMESTAMPTZ)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=public.oak_current_user_id() AND role='ADMIN') THEN
  RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 51 THEN RAISE EXCEPTION 'Invalid limit' USING ERRCODE='22023'; END IF;
 IF p_after IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.belt_evaluation_applications WHERE id=p_after AND reviewed_at IS NOT NULL) THEN
  RAISE EXCEPTION 'Invalid cursor' USING ERRCODE='22023'; END IF;
 RETURN QUERY SELECT b.id,b.student_id,
  coalesce(nullif(btrim(concat_ws(' ',p."firstName",p.surname)),''),u."displayName")::text,b.reviewed_at
 FROM public.belt_evaluation_applications b JOIN public.student_enrollments e ON e.id=b.enrollment_id AND e."userId"=b.student_id
 JOIN public.registration_applications a ON a.id=e."applicationId" AND a."currentUserId"=b.student_id
 JOIN public.users u ON u.id=b.student_id
 LEFT JOIN public.student_profiles p ON p."applicationId"=a.id
 WHERE b.reviewed_at IS NOT NULL AND u.role='STUDENT' AND u.status='ACTIVE' AND u."emailVerifiedAt" IS NOT NULL
  AND a.stage='SUBMITTED' AND a.status='ENROLLED' AND a."studentType"='NEW_WHITE_BELT'
  AND coalesce((public.oak_module_3_read(b.student_id)->>'eligible')::boolean,false)
  AND (p_after IS NULL OR b.id>p_after)
  AND NOT EXISTS(SELECT 1 FROM public.belt_evaluation_applications newer
   WHERE newer.student_id=b.student_id AND (newer.submitted_at,newer.id)>(b.submitted_at,b.id))
 ORDER BY b.id LIMIT p_limit;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_3_schedule_candidates(UUID,INTEGER) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_module_3_schedule_candidates(UUID,INTEGER) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE principal TEXT; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_3_schedule_candidates(UUID,INTEGER),public.oak_module_3_schedule_roster_guard() FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
