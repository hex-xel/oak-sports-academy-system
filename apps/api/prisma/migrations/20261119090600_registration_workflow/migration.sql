BEGIN;
ALTER TABLE public.registration_applications ADD COLUMN workflow_version integer NOT NULL DEFAULT 1
  CHECK (workflow_version IN (1,2));
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
CREATE FUNCTION public.oak_registration_start_with_workflow(
  p_email text,p_password text,p_type text,p_operation uuid,p_user uuid,p_app uuid,
  p_cap text,p_challenge uuid,p_digest text,p_retry boolean,p_expected text,p_audit text,p_workflow integer
) RETURNS TABLE(outcome text,"challengeId" uuid,"codeExpiresAt" timestamptz(3),
  "resendAfter" timestamptz(3),"registrationExpiresAt" timestamptz(3),"deliveryId" uuid,issued boolean,"retryAfter" integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE result record; was_existing boolean;
BEGIN
  IF p_workflow IS NULL OR p_workflow NOT IN (1,2) THEN
    RAISE EXCEPTION 'Invalid registration workflow' USING ERRCODE='22023';
  END IF;
  SELECT EXISTS(SELECT 1 FROM public.registration_applications WHERE id=p_app) INTO was_existing;
  SELECT * INTO result FROM public.oak_registration_start(
    p_email,p_password,p_type,p_operation,p_user,p_app,p_cap,p_challenge,p_digest,p_retry,p_expected,p_audit);
  IF NOT FOUND THEN RETURN; END IF;
  IF result.outcome='OK' THEN
    UPDATE public.registration_applications
      SET workflow_version=greatest(workflow_version,CASE WHEN was_existing THEN p_workflow ELSE 2 END)
      WHERE id=p_app;
  END IF;
  RETURN QUERY SELECT result.outcome,result."challengeId",result."codeExpiresAt",result."resendAfter",
    result."registrationExpiresAt",result."deliveryId",result.issued,result."retryAfter";
END;
$fn$;
ALTER FUNCTION public.oak_registration_start_with_workflow(text,text,text,uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)
  OWNER TO oak_registration_owner;
REVOKE ALL ON FUNCTION public.oak_registration_start_with_workflow(text,text,text,uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_registration_start_with_workflow(text,text,text,uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer) TO oak_runtime;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
