BEGIN;
CREATE TABLE public.registration_submission_emails (
  "applicationId" uuid PRIMARY KEY REFERENCES public.registration_applications(id) ON DELETE RESTRICT,
  state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','SENDING','SENT','FAILED')),
  lease uuid,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  provider_id text,
  accepted_at timestamptz
);
ALTER TABLE public.registration_submission_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.registration_submission_emails FORCE ROW LEVEL SECURITY;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.registration_submission_emails TO oak_registration_owner;
CREATE POLICY submission_email_owner ON public.registration_submission_emails TO oak_registration_owner USING(true) WITH CHECK(true);
GRANT CREATE ON SCHEMA public TO oak_registration_owner;

-- Persist and claim only the caller's submitted selection. A short lease prevents
-- concurrent HTTP retries from issuing independent sends with the same payload.
CREATE FUNCTION public.oak_registration_submission_email(p_lease uuid)
RETURNS TABLE(recipient text, applicant text, starts_at timestamptz, ends_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app uuid := public.oak_current_registration_id(true); delivery public.registration_submission_emails%ROWTYPE;
BEGIN
  IF app IS NULL THEN RAISE EXCEPTION 'Registration authorization required' USING ERRCODE='28000'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.registration_applications a JOIN public.registration_trial_choices c ON c.application_id=a.id
    WHERE a.id=app AND a.stage='SUBMITTED') THEN RETURN; END IF;
  INSERT INTO public.registration_submission_emails("applicationId") VALUES(app) ON CONFLICT DO NOTHING;
  SELECT * INTO delivery FROM public.registration_submission_emails WHERE "applicationId"=app FOR UPDATE;
  IF p_lease IS NULL OR delivery.state='SENT' OR (delivery.state='SENDING' AND delivery.lease_until>clock_timestamp()) THEN RETURN; END IF;
  UPDATE public.registration_submission_emails SET state='SENDING',lease=p_lease,
    lease_until=clock_timestamp()+interval '30 seconds',attempts=attempts+1 WHERE "applicationId"=app;
  RETURN QUERY SELECT a."registeredEmail"::text,p."firstName"::text,c.selected_start,c.selected_end
    FROM public.registration_applications a JOIN public.student_profiles p ON p."applicationId"=a.id
    JOIN public.registration_trial_choices c ON c.application_id=a.id WHERE a.id=app;
END;
$fn$;
CREATE FUNCTION public.oak_registration_submission_email_result(p_lease uuid,p_provider text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app uuid := public.oak_current_registration_id(true);
BEGIN
  IF app IS NULL THEN RAISE EXCEPTION 'Registration authorization required' USING ERRCODE='28000'; END IF;
  UPDATE public.registration_submission_emails SET state=CASE WHEN p_provider IS NULL THEN 'FAILED' ELSE 'SENT' END,
    provider_id=p_provider,accepted_at=CASE WHEN p_provider IS NULL THEN NULL ELSE clock_timestamp() END,
    lease=NULL,lease_until=NULL
    WHERE "applicationId"=app AND lease=p_lease AND state='SENDING';
END;
$fn$;
ALTER FUNCTION public.oak_registration_submission_email(uuid) OWNER TO oak_registration_owner;
ALTER FUNCTION public.oak_registration_submission_email_result(uuid,text) OWNER TO oak_registration_owner;
REVOKE ALL ON FUNCTION public.oak_registration_submission_email(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.oak_registration_submission_email_result(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_registration_submission_email(uuid) TO oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_registration_submission_email_result(uuid,text) TO oak_runtime;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
