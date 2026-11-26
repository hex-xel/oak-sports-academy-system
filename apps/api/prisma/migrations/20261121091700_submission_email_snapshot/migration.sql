BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
ALTER TABLE public.registration_submission_emails ADD COLUMN message_snapshot JSONB;
-- Preserve the context available at rollout for legacy attempts; never resend or change delivery state.
UPDATE public.registration_submission_emails e SET message_snapshot=jsonb_build_object(
 'recipient',a."registeredEmail",'applicant',p."firstName",'startsAt',c.selected_start,'endsAt',c.selected_end,
 'automaticallyScheduled',c.automatically_scheduled)
 FROM public.registration_applications a JOIN public.student_profiles p ON p."applicationId"=a.id
 JOIN public.registration_trial_choices c ON c.application_id=a.id WHERE e."applicationId"=a.id;
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;
CREATE FUNCTION public.oak_submission_email_snapshot(p_app UUID)
RETURNS TABLE(recipient TEXT,applicant TEXT,starts_at TIMESTAMPTZ,ends_at TIMESTAMPTZ,automatically_scheduled BOOLEAN)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE snapshot JSONB;
BEGIN
 IF NOT public.oak_registration_is_admin() AND public.oak_current_registration_id(true) IS DISTINCT FROM p_app THEN
  RAISE EXCEPTION 'Registration authorization required' USING ERRCODE='28000'; END IF;
 SELECT e.message_snapshot INTO snapshot FROM public.registration_submission_emails e WHERE e."applicationId"=p_app FOR UPDATE;
 IF NOT FOUND THEN RETURN;END IF;
 IF snapshot IS NULL THEN
  SELECT jsonb_build_object('recipient',a."registeredEmail",'applicant',p."firstName",'startsAt',c.selected_start,'endsAt',c.selected_end,
   'automaticallyScheduled',c.automatically_scheduled) INTO snapshot
   FROM public.registration_applications a JOIN public.student_profiles p ON p."applicationId"=a.id
   JOIN public.registration_trial_choices c ON c.application_id=a.id WHERE a.id=p_app;
  IF snapshot IS NULL THEN RAISE EXCEPTION 'Submission message context unavailable' USING ERRCODE='23514';END IF;
  UPDATE public.registration_submission_emails SET message_snapshot=snapshot WHERE "applicationId"=p_app;
 END IF;
 RETURN QUERY SELECT snapshot->>'recipient',snapshot->>'applicant',(snapshot->>'startsAt')::timestamptz,
  (snapshot->>'endsAt')::timestamptz,(snapshot->>'automaticallyScheduled')::boolean;
END $fn$;
CREATE FUNCTION public.oak_registration_submission_email_v2(p_lease UUID)
RETURNS TABLE(recipient TEXT,applicant TEXT,starts_at TIMESTAMPTZ,ends_at TIMESTAMPTZ,automatically_scheduled BOOLEAN)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app UUID:=public.oak_current_registration_id(true); claimed RECORD;
BEGIN
 SELECT * INTO claimed FROM public.oak_registration_submission_email(p_lease);
 -- Even without a sender, freeze the newly persisted intent in this submission transaction.
 PERFORM * FROM public.oak_submission_email_snapshot(app);
 IF claimed.recipient IS NOT NULL THEN RETURN QUERY SELECT * FROM public.oak_submission_email_snapshot(app);END IF;
END $fn$;
CREATE FUNCTION public.oak_admin_submission_email_claim_v2(p_app UUID,p_lease UUID)
RETURNS TABLE(recipient TEXT,applicant TEXT,starts_at TIMESTAMPTZ,ends_at TIMESTAMPTZ,automatically_scheduled BOOLEAN)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE claimed RECORD;
BEGIN
 SELECT * INTO claimed FROM public.oak_admin_submission_email_claim(p_app,p_lease);
 IF claimed.recipient IS NOT NULL THEN RETURN QUERY SELECT * FROM public.oak_submission_email_snapshot(p_app);END IF;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_submission_email_snapshot(UUID),public.oak_registration_submission_email_v2(UUID),
 public.oak_admin_submission_email_claim_v2(UUID,UUID) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_registration_submission_email_v2(UUID),public.oak_admin_submission_email_claim_v2(UUID,UUID) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
DO $acl$ DECLARE principal TEXT;BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_submission_email_snapshot(UUID),public.oak_registration_submission_email_v2(UUID),public.oak_admin_submission_email_claim_v2(UUID,UUID) FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
