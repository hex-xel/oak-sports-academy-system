-- T024 foundation: not called by submission until receipt/email integration is ready.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
ALTER TABLE public.registration_trial_choices ADD COLUMN automatically_scheduled BOOLEAN NOT NULL DEFAULT false;
GRANT UPDATE(automatically_scheduled) ON public.registration_trial_choices TO oak_registration_owner;
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;
CREATE FUNCTION public.oak_registration_schedule_trial(p_slot UUID,p_version INTEGER)
RETURNS TABLE(outcome TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app UUID:=public.oak_current_registration_id(true); application public.registration_applications;
 choice public.registration_trial_choices; slot public.trial_slots; reserved RECORD; saved TIMESTAMPTZ(3):=clock_timestamp();
BEGIN
 IF app IS NULL THEN RAISE EXCEPTION 'Registration authorization required' USING ERRCODE='28000'; END IF;
 -- Match the cross-scheduling trigger lock before row locks on application/slot.
 PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
 SELECT a.* INTO application FROM public.registration_applications a WHERE a.id=app FOR UPDATE;
 SELECT c.* INTO choice FROM public.registration_trial_choices c WHERE c.application_id=app;
 IF choice.application_id IS NOT NULL THEN
  -- Old reservations/accepted receipt messages are never upgraded by a retry.
  RETURN QUERY SELECT CASE WHEN choice.slot_id=p_slot AND choice.selected_version=p_version
    THEN CASE WHEN choice.automatically_scheduled THEN 'OK' ELSE 'LEGACY' END ELSE 'CONFLICT' END::text;
  RETURN;
 END IF;
 IF application.stage<>'SUBMITTED' OR application.status<>'NEW' OR application."submitOperationId" IS NULL
  OR EXISTS(SELECT 1 FROM public.trial_assessments t WHERE t."applicationId"=app)
  OR EXISTS(SELECT 1 FROM public.registration_submission_emails e WHERE e."applicationId"=app) THEN
  RETURN QUERY SELECT 'CONFLICT'::text;RETURN;
 END IF;
 SELECT * INTO reserved FROM public.oak_registration_reserve_trial(p_slot,p_version);
 IF reserved.outcome IS DISTINCT FROM 'OK' THEN RETURN QUERY SELECT reserved.outcome::text;RETURN;END IF;
 SELECT s.* INTO slot FROM public.trial_slots s WHERE s.id=p_slot;
 SELECT c.* INTO choice FROM public.registration_trial_choices c WHERE c.application_id=app;
 INSERT INTO public.trial_assessments(id,"applicationId","operationId",version,"startsAt","endsAt",timezone,capacity,"scheduledBy","createdAt","updatedAt")
 VALUES(gen_random_uuid(),app,application."submitOperationId",1,choice.selected_start,choice.selected_end,'Asia/Manila',slot.capacity,
  application."userId",saved,saved);
 UPDATE public.registration_trial_choices SET automatically_scheduled=true WHERE application_id=app;
 UPDATE public.registration_applications SET status='FREE_TRIAL_SCHEDULED',version=version+1,"updatedAt"=saved WHERE id=app;
 RETURN QUERY SELECT 'OK'::text;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_registration_schedule_trial(UUID,INTEGER) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_registration_schedule_trial(UUID,INTEGER) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
DO $acl$ DECLARE principal TEXT;BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_registration_schedule_trial(UUID,INTEGER) FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
