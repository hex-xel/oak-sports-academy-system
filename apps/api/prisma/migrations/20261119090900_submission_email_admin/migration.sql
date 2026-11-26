BEGIN;
GRANT SELECT ON public.registration_submission_emails TO oak_runtime;
CREATE POLICY submission_email_admin_read ON public.registration_submission_emails
  FOR SELECT TO oak_runtime USING(public.oak_registration_is_admin());
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
CREATE FUNCTION public.oak_admin_submission_email_claim(p_app uuid,p_lease uuid)
RETURNS TABLE(recipient text,applicant text,starts_at timestamptz,ends_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE delivery public.registration_submission_emails%ROWTYPE;
BEGIN
  IF NOT public.oak_registration_is_admin() THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
  IF p_lease IS NULL OR NOT EXISTS(SELECT 1 FROM public.registration_applications a WHERE a.id=p_app
    AND a."currentUserId" IS NOT NULL AND a.stage='SUBMITTED' AND a.status IN ('NEW','FREE_TRIAL_SCHEDULED')) THEN RETURN; END IF;
  SELECT * INTO delivery FROM public.registration_submission_emails WHERE "applicationId"=p_app FOR UPDATE;
  IF NOT FOUND OR delivery.state='SENT' OR (delivery.state='SENDING' AND delivery.lease_until>clock_timestamp()) THEN RETURN; END IF;
  UPDATE public.registration_submission_emails SET state='SENDING',lease=p_lease,
    lease_until=clock_timestamp()+interval '30 seconds',attempts=attempts+1 WHERE "applicationId"=p_app;
  RETURN QUERY SELECT a."registeredEmail"::text,p."firstName"::text,c.selected_start,c.selected_end
    FROM public.registration_applications a JOIN public.student_profiles p ON p."applicationId"=a.id
    JOIN public.registration_trial_choices c ON c.application_id=a.id WHERE a.id=p_app;
END;
$fn$;
CREATE FUNCTION public.oak_admin_submission_email_result(p_app uuid,p_lease uuid,p_provider text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF NOT public.oak_registration_is_admin() THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
  UPDATE public.registration_submission_emails SET state=CASE WHEN p_provider IS NULL THEN 'FAILED' ELSE 'SENT' END,
    provider_id=p_provider,accepted_at=CASE WHEN p_provider IS NULL THEN NULL ELSE clock_timestamp() END,
    lease=NULL,lease_until=NULL WHERE "applicationId"=p_app AND lease=p_lease AND state='SENDING';
END;
$fn$;
ALTER FUNCTION public.oak_admin_submission_email_claim(uuid,uuid) OWNER TO oak_registration_owner;
ALTER FUNCTION public.oak_admin_submission_email_result(uuid,uuid,text) OWNER TO oak_registration_owner;
REVOKE ALL ON FUNCTION public.oak_admin_submission_email_claim(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.oak_admin_submission_email_result(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_admin_submission_email_claim(uuid,uuid) TO oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_admin_submission_email_result(uuid,uuid,text) TO oak_runtime;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
