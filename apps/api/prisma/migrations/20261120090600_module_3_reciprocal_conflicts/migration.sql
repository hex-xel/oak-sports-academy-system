BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT SELECT ON public.module_3_sessions,public.module_3_session_members,public.session_assignments TO oak_registration_owner;
CREATE POLICY module_3_conflict_session_read ON public.module_3_sessions FOR SELECT TO oak_registration_owner USING(true);
CREATE POLICY module_3_conflict_member_read ON public.module_3_session_members FOR SELECT TO oak_registration_owner USING(true);
CREATE POLICY module_3_conflict_assignment_read ON public.session_assignments FOR SELECT TO oak_registration_owner USING(true);
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;
CREATE FUNCTION public.oak_guard_module_3_overlap() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE start_at TIMESTAMPTZ; end_at TIMESTAMPTZ; target UUID; coach UUID; area UUID;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 IF TG_TABLE_NAME='module_3_sessions' THEN
  IF NEW.state='CANCELLED' THEN RETURN NEW; END IF;
  start_at:=NEW.starts_at; end_at:=NEW.ends_at; target:=NEW.id; coach:=NEW.coach_id; area:=NEW.area_id;
  IF EXISTS(SELECT 1 FROM public.module_3_sessions s WHERE s.id<>target AND s.state<>'CANCELLED'
    AND s.starts_at<end_at AND start_at<s.ends_at AND (s.coach_id=coach OR s.area_id=area))
   OR EXISTS(SELECT 1 FROM public.group_training_sessions s WHERE s.state<>'CANCELLED'
    AND s."startsAt"<end_at AND start_at<s."endsAt" AND (s."coachId"=coach OR s."areaId"=area))
   OR EXISTS(SELECT 1 FROM public.trial_slots s WHERE s.starts_at<end_at AND start_at<s.ends_at AND
    (s.active OR EXISTS(SELECT 1 FROM public.registration_trial_choices c JOIN public.registration_applications a ON a.id=c.application_id
      WHERE c.slot_id=s.id AND a."currentUserId" IS NOT NULL AND a.status IN('NEW','FREE_TRIAL_SCHEDULED'))))
   OR EXISTS(SELECT 1 FROM public.trial_assessments t JOIN public.registration_applications a ON a.id=t."applicationId"
    WHERE a.status='FREE_TRIAL_SCHEDULED' AND t."startsAt"<end_at AND start_at<t."endsAt") THEN
   RAISE EXCEPTION 'oak_module_3_schedule_overlap' USING ERRCODE='23P01';
  END IF;
 ELSIF TG_TABLE_NAME='group_training_sessions' THEN
  IF NEW.state='CANCELLED' THEN RETURN NEW; END IF;
  IF EXISTS(SELECT 1 FROM public.module_3_sessions s WHERE s.state<>'CANCELLED'
    AND s.starts_at<NEW."endsAt" AND NEW."startsAt"<s.ends_at
    AND (s.coach_id=NEW."coachId" OR s.area_id=NEW."areaId")) THEN
   RAISE EXCEPTION 'oak_module_3_schedule_overlap' USING ERRCODE='23P01'; END IF;
 ELSE
  IF TG_TABLE_NAME='trial_slots' THEN
   IF NOT NEW.active AND NOT EXISTS(SELECT 1 FROM public.registration_trial_choices c JOIN public.registration_applications a ON a.id=c.application_id
     WHERE c.slot_id=NEW.id AND a."currentUserId" IS NOT NULL AND a.status IN('NEW','FREE_TRIAL_SCHEDULED')) THEN RETURN NEW; END IF;
   start_at:=NEW.starts_at; end_at:=NEW.ends_at;
  ELSE start_at:=NEW."startsAt"; end_at:=NEW."endsAt"; END IF;
  IF EXISTS(SELECT 1 FROM public.module_3_sessions s WHERE s.state<>'CANCELLED' AND s.starts_at<end_at AND start_at<s.ends_at) THEN
   RAISE EXCEPTION 'oak_module_3_schedule_overlap' USING ERRCODE='23P01'; END IF;
 END IF;
 RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_guard_module_3_overlap() FROM PUBLIC,oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
CREATE TRIGGER module_3_overlap BEFORE INSERT OR UPDATE OF starts_at,ends_at,state,coach_id,area_id ON public.module_3_sessions
 FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_3_overlap();
CREATE TRIGGER module_3_overlap BEFORE INSERT OR UPDATE OF "startsAt","endsAt",state,"coachId","areaId" ON public.group_training_sessions
 FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_3_overlap();
CREATE TRIGGER module_3_overlap BEFORE INSERT OR UPDATE OF starts_at,ends_at,active ON public.trial_slots
 FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_3_overlap();
CREATE TRIGGER module_3_overlap BEFORE INSERT OR UPDATE OF "startsAt","endsAt" ON public.trial_assessments
 FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_3_overlap();
DO $acl$ DECLARE principal TEXT; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_guard_module_3_overlap() FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
