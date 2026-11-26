BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;
CREATE FUNCTION public.oak_guard_module_3_participant_overlap() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE student UUID; students UUID[];
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 IF TG_TABLE_NAME='module_3_session_members' THEN students:=ARRAY[NEW.student_id];
 ELSIF TG_TABLE_NAME='session_assignments' THEN students:=ARRAY[NEW."studentId"];
 ELSIF TG_TABLE_NAME='module_3_sessions' THEN
  SELECT array_agg(student_id ORDER BY student_id) INTO students FROM public.module_3_session_members WHERE session_id=NEW.id AND state='ACTIVE';
 ELSE
  SELECT array_agg("studentId" ORDER BY "studentId") INTO students FROM public.session_assignments WHERE "sessionId"=NEW.id AND state='ACTIVE';
 END IF;
 FOREACH student IN ARRAY coalesce(students,ARRAY[]::uuid[]) LOOP
 IF EXISTS(SELECT 1 FROM public.module_3_session_members a JOIN public.module_3_sessions s ON s.id=a.session_id
  JOIN public.module_3_session_members b ON b.student_id=a.student_id AND b.session_id<>a.session_id AND b.state='ACTIVE'
  JOIN public.module_3_sessions other ON other.id=b.session_id
  WHERE a.student_id=student AND a.state='ACTIVE' AND s.state<>'CANCELLED' AND other.state<>'CANCELLED'
   AND s.starts_at<other.ends_at AND other.starts_at<s.ends_at)
 OR EXISTS(SELECT 1 FROM public.module_3_session_members a JOIN public.module_3_sessions s ON s.id=a.session_id
  JOIN public.session_assignments b ON b."studentId"=a.student_id AND b.state='ACTIVE'
  JOIN public.group_training_sessions other ON other.id=b."sessionId"
  WHERE a.student_id=student AND a.state='ACTIVE' AND s.state<>'CANCELLED' AND other.state<>'CANCELLED'
   AND s.starts_at<other."endsAt" AND other."startsAt"<s.ends_at) THEN
  RAISE EXCEPTION 'oak_module_3_participant_overlap' USING ERRCODE='23P01';
 END IF;
 END LOOP;
 RETURN NULL;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_guard_module_3_participant_overlap() FROM PUBLIC,oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
CREATE CONSTRAINT TRIGGER module_3_participant_overlap AFTER INSERT OR UPDATE ON public.module_3_session_members
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_3_participant_overlap();
CREATE CONSTRAINT TRIGGER module_3_participant_overlap AFTER INSERT OR UPDATE ON public.session_assignments
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_3_participant_overlap();
CREATE CONSTRAINT TRIGGER module_3_participant_overlap AFTER UPDATE ON public.module_3_sessions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_3_participant_overlap();
CREATE CONSTRAINT TRIGGER module_3_participant_overlap AFTER UPDATE ON public.group_training_sessions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_3_participant_overlap();
DO $acl$ DECLARE principal TEXT; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_guard_module_3_participant_overlap() FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
