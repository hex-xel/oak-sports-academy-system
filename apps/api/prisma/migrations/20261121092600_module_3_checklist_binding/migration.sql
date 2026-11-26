-- T025 private appointment evidence prerequisite. No new runtime writer is exposed.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
CREATE TABLE public.module_checklist_appointments(
 "attemptId" uuid PRIMARY KEY,
 "studentId" uuid NOT NULL,
 module smallint NOT NULL DEFAULT 3 CHECK(module=3),
 "memberId" uuid NOT NULL,
 "appointmentId" uuid NOT NULL,
 "appointmentVersion" integer NOT NULL CHECK("appointmentVersion">0),
 "memberVersion" integer NOT NULL CHECK("memberVersion">0),
 "startsAt" timestamptz(3) NOT NULL,
 "endsAt" timestamptz(3) NOT NULL,
 "recordedAt" timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
 CHECK(isfinite("startsAt") AND isfinite("endsAt") AND "endsAt">"startsAt"),
 UNIQUE("appointmentId","studentId"),
 FOREIGN KEY("attemptId","studentId",module) REFERENCES public.module_checklist_attempts(id,"studentId",module) ON DELETE RESTRICT,
 FOREIGN KEY("memberId","appointmentId","studentId") REFERENCES public.module_3_session_members(id,session_id,student_id) ON DELETE RESTRICT
);
ALTER TABLE public.module_checklist_appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.module_checklist_appointments FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.module_checklist_appointments FROM PUBLIC,oak_runtime,oak_enrollment_owner,oak_scheduling_owner;
GRANT SELECT,INSERT ON public.module_checklist_appointments TO oak_enrollment_owner;
GRANT SELECT ON public.module_checklist_appointments TO oak_scheduling_owner;
CREATE POLICY checklist_appointment_internal ON public.module_checklist_appointments TO oak_enrollment_owner USING(true) WITH CHECK(true);
CREATE POLICY checklist_appointment_schedule_read ON public.module_checklist_appointments FOR SELECT TO oak_scheduling_owner USING(true);
CREATE TRIGGER checklist_appointment_immutable BEFORE UPDATE OR DELETE ON public.module_checklist_appointments
 FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_history();

GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
-- Called only inside the future enrollment writer. Scheduling lock comes before
-- Student locks so a reschedule cannot race the frozen evidence snapshot.
CREATE FUNCTION public.oak_module_checklist_appointment(p_student uuid,p_appointment uuid,p_version integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); booking public.module_3_sessions; member public.module_3_session_members;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN
  RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
 IF p_student IS NULL OR p_appointment IS NULL OR p_version IS NULL OR p_version<1 THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 PERFORM 1 FROM public.users WHERE id=actor AND role='ADMIN' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
 SELECT * INTO booking FROM public.module_3_sessions WHERE id=p_appointment FOR SHARE;
 IF NOT FOUND OR booking.version<>p_version OR booking.state<>'PUBLISHED' OR booking.published_at IS NULL
  OR booking.ends_at>clock_timestamp() THEN RETURN NULL; END IF;
 SELECT * INTO member FROM public.module_3_session_members
 WHERE session_id=p_appointment AND student_id=p_student AND state='ACTIVE' FOR SHARE;
 IF NOT FOUND OR EXISTS(SELECT 1 FROM public.module_checklist_appointments
  WHERE "appointmentId"=p_appointment AND "studentId"=p_student) THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('memberId',member.id,'appointmentId',booking.id,'studentId',member.student_id,
  'applicationId',member.application_id,'enrollmentId',member.enrollment_id,'appointmentVersion',booking.version,
  'memberVersion',member.version,'startsAt',booking.starts_at,'endsAt',booking.ends_at);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_checklist_appointment(uuid,uuid,integer) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_module_checklist_appointment(uuid,uuid,integer) TO oak_enrollment_owner;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
DO $acl$ DECLARE principal text; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON public.module_checklist_appointments FROM %I',principal);
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_checklist_appointment(uuid,uuid,integer) FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
