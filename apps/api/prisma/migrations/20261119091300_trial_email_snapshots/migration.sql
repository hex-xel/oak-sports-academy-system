BEGIN;
ALTER TABLE public.email_deliveries ADD COLUMN trial_snapshot jsonb;
UPDATE public.email_deliveries d SET trial_snapshot=jsonb_build_object(
  'recipientEmail',a."registeredEmail",'applicantName',coalesce(u."displayName",'Applicant'),
  'startsAt',t."startsAt",'endsAt',t."endsAt")
  FROM public.registration_applications a JOIN public.users u ON u.id=a."userId"
  JOIN public.trial_assessments t ON t."applicationId"=a.id
  WHERE d."applicationId"=a.id AND d.kind='TRIAL';
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
CREATE FUNCTION public.oak_capture_trial_email(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF NOT public.oak_registration_is_admin() THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
  UPDATE public.email_deliveries d SET trial_snapshot=jsonb_build_object(
    'recipientEmail',a."registeredEmail",'applicantName',coalesce(u."displayName",'Applicant'),
    'startsAt',t."startsAt",'endsAt',t."endsAt")
    FROM public.registration_applications a JOIN public.users u ON u.id=a."userId"
    JOIN public.trial_assessments t ON t."applicationId"=a.id
    WHERE d.id=p_id AND d."applicationId"=a.id AND d.kind='TRIAL' AND d.trial_snapshot IS NULL;
END;
$fn$;
ALTER FUNCTION public.oak_capture_trial_email(uuid) OWNER TO oak_registration_owner;
REVOKE ALL ON FUNCTION public.oak_capture_trial_email(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_capture_trial_email(uuid) TO oak_runtime;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
