BEGIN;
ALTER TABLE public.trial_slot_operations ADD COLUMN change_snapshot jsonb;
CREATE TABLE public.trial_slot_change_emails (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "operationId" uuid NOT NULL REFERENCES public.trial_slot_operations(operation_id) ON DELETE RESTRICT,
  "applicationId" uuid NOT NULL REFERENCES public.registration_applications(id) ON DELETE RESTRICT,
  recipient text NOT NULL, applicant text NOT NULL,
  old_start timestamptz(3) NOT NULL, old_end timestamptz(3) NOT NULL,
  new_start timestamptz(3) NOT NULL, new_end timestamptz(3) NOT NULL,
  confirmed boolean NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','SENDING','SENT','FAILED','SUPERSEDED')),
  lease uuid, lease_until timestamptz, attempts integer NOT NULL DEFAULT 0,
  provider_id text, accepted_at timestamptz,
  UNIQUE("operationId","applicationId")
);
CREATE INDEX trial_slot_change_emails_pending ON public.trial_slot_change_emails(state,"operationId");
ALTER TABLE public.trial_slot_change_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_slot_change_emails FORCE ROW LEVEL SECURITY;
GRANT SELECT ON public.trial_slot_change_emails TO oak_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.trial_slot_change_emails TO oak_registration_owner;
CREATE POLICY trial_change_email_admin ON public.trial_slot_change_emails FOR SELECT TO oak_runtime USING(public.oak_registration_is_admin());
CREATE POLICY trial_change_email_owner ON public.trial_slot_change_emails TO oak_registration_owner USING(true) WITH CHECK(true);
GRANT CREATE ON SCHEMA public TO oak_registration_owner;

CREATE FUNCTION public.oak_trial_slot_change_preview(p_slot uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE slot public.trial_slots%ROWTYPE; applicants jsonb;
BEGIN
  IF NOT public.oak_registration_is_admin() THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
  SELECT * INTO slot FROM public.trial_slots WHERE id=p_slot;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',a.id,'version',a.version,'status',a.status,
    'name',coalesce(p."firstName",'Applicant')) ORDER BY a.id),'[]'::jsonb) INTO applicants
    FROM public.registration_trial_choices c JOIN public.registration_applications a ON a.id=c.application_id
    LEFT JOIN public.student_profiles p ON p."applicationId"=a.id
    WHERE c.slot_id=p_slot AND a.status<>'REJECTED' AND a."currentUserId" IS NOT NULL;
  RETURN jsonb_build_object('token',md5(jsonb_build_object('slot',to_jsonb(slot),'applicants',applicants)::text),
    'version',slot.version,'applicants',applicants,'startsAt',slot.starts_at,'endsAt',slot.ends_at);
END;
$fn$;

CREATE FUNCTION public.oak_trial_slot_change(p_slot uuid,p_operation uuid,p_version integer,
  p_start timestamptz,p_end timestamptz,p_capacity integer,p_active boolean,p_token text,p_confirmed boolean)
RETURNS TABLE(outcome text,new_version integer,delivery_ids uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE slot public.trial_slots%ROWTYPE; op public.trial_slot_operations%ROWTYPE;
  preview jsonb; payload jsonb; affected integer; applicant record; changed boolean; deliveries uuid[];
BEGIN
  IF NOT public.oak_registration_is_admin() THEN RETURN QUERY SELECT 'FORBIDDEN'::text,NULL::integer,NULL::uuid[]; RETURN; END IF;
  IF p_start IS NULL OR p_end IS NULL OR p_end<=p_start OR p_capacity IS NULL OR p_capacity NOT BETWEEN 1 AND 10
    OR p_active IS NULL OR p_operation IS NULL OR p_confirmed IS DISTINCT FROM true OR p_token IS NULL THEN
    RETURN QUERY SELECT 'INVALID'::text,NULL::integer,NULL::uuid[]; RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_operation::text,1911));
  payload:=jsonb_build_object('id',p_slot,'version',p_version,'start',p_start,'end',p_end,'capacity',p_capacity,'active',p_active,'affectedToken',p_token);
  SELECT * INTO op FROM public.trial_slot_operations WHERE operation_id=p_operation;
  IF FOUND THEN
    IF op.actor_id=public.oak_current_user_id() AND op.payload=payload THEN
      SELECT coalesce(array_agg(e.id ORDER BY e.id),'{}'::uuid[]) INTO deliveries FROM public.trial_slot_change_emails e WHERE e."operationId"=p_operation;
      RETURN QUERY SELECT 'REPLAY'::text,op.result_version,deliveries;
    ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::integer,NULL::uuid[]; END IF;
    RETURN;
  END IF;
  -- Match registration submission/confirmation lock order: applications, then slot.
  PERFORM a.id FROM public.registration_applications a JOIN public.registration_trial_choices c ON c.application_id=a.id
    WHERE c.slot_id=p_slot ORDER BY a.id FOR UPDATE OF a;
  SELECT * INTO slot FROM public.trial_slots WHERE id=p_slot FOR UPDATE;
  IF NOT FOUND OR slot.version IS DISTINCT FROM p_version THEN
    RETURN QUERY SELECT 'CONFLICT'::text,NULL::integer,NULL::uuid[]; RETURN;
  END IF;
  preview:=public.oak_trial_slot_change_preview(p_slot);
  affected:=jsonb_array_length(preview->'applicants');
  IF p_start<=clock_timestamp() OR preview->>'token' IS DISTINCT FROM p_token OR (affected>0 AND slot.starts_at<=clock_timestamp())
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(preview->'applicants') a WHERE a->>'status' NOT IN ('NEW','FREE_TRIAL_SCHEDULED'))
    OR EXISTS(SELECT 1 FROM public.trial_slot_change_emails e JOIN public.trial_slot_operations o ON o.operation_id=e."operationId"
      WHERE o.slot_id=p_slot AND e.state='SENDING' AND e.lease_until>clock_timestamp()) THEN
    RETURN QUERY SELECT 'CONFLICT'::text,NULL::integer,NULL::uuid[]; RETURN;
  END IF;
  IF p_capacity<affected THEN RETURN QUERY SELECT 'CAPACITY'::text,NULL::integer,NULL::uuid[]; RETURN; END IF;
  changed:=p_start IS DISTINCT FROM slot.starts_at OR p_end IS DISTINCT FROM slot.ends_at;
  UPDATE public.trial_slots SET starts_at=p_start,ends_at=p_end,capacity=p_capacity,active=p_active,version=version+1 WHERE id=p_slot;
  INSERT INTO public.trial_slot_operations(operation_id,slot_id,actor_id,payload,result_version,change_snapshot)
    VALUES(p_operation,p_slot,public.oak_current_user_id(),payload,slot.version+1,
      jsonb_build_object('before',to_jsonb(slot),'after',payload,'applicants',preview->'applicants'));
  IF changed THEN
    UPDATE public.trial_slot_change_emails e SET state='SUPERSEDED',lease=NULL,lease_until=NULL
      FROM public.trial_slot_operations o WHERE e."operationId"=o.operation_id AND o.slot_id=p_slot AND e.state<>'SENT';
  END IF;
    FOR applicant IN SELECT a.id,a.status,a."registeredEmail",coalesce(p."firstName",'Applicant') AS name
      FROM public.registration_applications a JOIN public.registration_trial_choices c ON c.application_id=a.id
      LEFT JOIN public.student_profiles p ON p."applicationId"=a.id
      WHERE c.slot_id=p_slot AND a."currentUserId" IS NOT NULL AND a.status IN ('NEW','FREE_TRIAL_SCHEDULED') ORDER BY a.id
    LOOP
      UPDATE public.registration_applications SET version=version+1 WHERE id=applicant.id;
      UPDATE public.trial_assessments SET "startsAt"=p_start,"endsAt"=p_end,capacity=p_capacity,
        version=version+1,"updatedAt"=clock_timestamp() WHERE "applicationId"=applicant.id AND "completedAt" IS NULL;
      IF changed THEN INSERT INTO public.trial_slot_change_emails("operationId","applicationId",recipient,applicant,old_start,old_end,new_start,new_end,confirmed)
        VALUES(p_operation,applicant.id,applicant."registeredEmail",applicant.name,slot.starts_at,slot.ends_at,p_start,p_end,applicant.status='FREE_TRIAL_SCHEDULED'); END IF;
    END LOOP;
  SELECT coalesce(array_agg(e.id ORDER BY e.id),'{}'::uuid[]) INTO deliveries FROM public.trial_slot_change_emails e WHERE e."operationId"=p_operation;
  RETURN QUERY SELECT 'OK'::text,slot.version+1,deliveries;
END;
$fn$;

CREATE FUNCTION public.oak_trial_change_email_claim(p_id uuid,p_lease uuid)
RETURNS SETOF public.trial_slot_change_emails
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF NOT public.oak_registration_is_admin() THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
  RETURN QUERY UPDATE public.trial_slot_change_emails SET state='SENDING',lease=p_lease,
    lease_until=clock_timestamp()+interval '30 seconds',attempts=attempts+1
    WHERE id=p_id AND (state IN ('PENDING','FAILED') OR (state='SENDING' AND lease_until<=clock_timestamp()))
    RETURNING *;
END;
$fn$;
CREATE FUNCTION public.oak_trial_change_email_result(p_id uuid,p_lease uuid,p_provider text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF NOT public.oak_registration_is_admin() THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
  UPDATE public.trial_slot_change_emails SET state=CASE WHEN p_provider IS NULL THEN 'FAILED' ELSE 'SENT' END,
    provider_id=p_provider,accepted_at=CASE WHEN p_provider IS NULL THEN NULL ELSE clock_timestamp() END,lease=NULL,lease_until=NULL
    WHERE id=p_id AND lease=p_lease AND state='SENDING';
END;
$fn$;
DO $roles$ DECLARE routine regprocedure;
BEGIN
  FOREACH routine IN ARRAY ARRAY[
    'public.oak_trial_slot_change_preview(uuid)'::regprocedure,
    'public.oak_trial_slot_change(uuid,uuid,integer,timestamptz,timestamptz,integer,boolean,text,boolean)'::regprocedure,
    'public.oak_trial_change_email_claim(uuid,uuid)'::regprocedure,
    'public.oak_trial_change_email_result(uuid,uuid,text)'::regprocedure]
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO oak_registration_owner',routine);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',routine);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO oak_runtime',routine);
  END LOOP;
END;
$roles$;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
CREATE OR REPLACE FUNCTION public.oak_assessment_interval_conflicts(p_start timestamptz,p_end timestamptz)
RETURNS TABLE(assessment boolean,training boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
  IF NOT public.oak_registration_is_admin() THEN RAISE EXCEPTION 'Administrator required' USING ERRCODE='42501'; END IF;
  IF p_start IS NULL OR p_end IS NULL OR p_end<=p_start THEN RAISE EXCEPTION 'Invalid interval' USING ERRCODE='22023'; END IF;
  RETURN QUERY SELECT
    EXISTS(SELECT 1 FROM public.trial_slots s WHERE (s.active OR EXISTS(SELECT 1 FROM public.registration_trial_choices c JOIN public.registration_applications a ON a.id=c.application_id WHERE c.slot_id=s.id AND a.status IN ('NEW','FREE_TRIAL_SCHEDULED') AND a."currentUserId" IS NOT NULL)) AND s.starts_at<p_end AND p_start<s.ends_at)
      OR EXISTS(SELECT 1 FROM public.trial_assessments t JOIN public.registration_applications a ON a.id=t."applicationId"
        WHERE a.status='FREE_TRIAL_SCHEDULED' AND t."startsAt"<p_end AND p_start<t."endsAt"),
    EXISTS(SELECT 1 FROM public.group_training_sessions s WHERE s.state<>'CANCELLED' AND s."startsAt"<p_end AND p_start<s."endsAt");
END;
$fn$;

CREATE OR REPLACE FUNCTION public.oak_guard_assessment_training_overlap()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE start_at timestamptz; end_at timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
  IF TG_TABLE_NAME='group_training_sessions' THEN
    IF NEW.state='CANCELLED' THEN RETURN NEW; END IF;
    start_at:=NEW."startsAt"; end_at:=NEW."endsAt";
    IF EXISTS(SELECT 1 FROM public.trial_slots s WHERE (s.active OR EXISTS(SELECT 1 FROM public.registration_trial_choices c JOIN public.registration_applications a ON a.id=c.application_id WHERE c.slot_id=s.id AND a.status IN ('NEW','FREE_TRIAL_SCHEDULED') AND a."currentUserId" IS NOT NULL)) AND s.starts_at<end_at AND start_at<s.ends_at)
      OR EXISTS(SELECT 1 FROM public.trial_assessments t JOIN public.registration_applications a ON a.id=t."applicationId"
        WHERE a.status='FREE_TRIAL_SCHEDULED' AND t."startsAt"<end_at AND start_at<t."endsAt") THEN
      RAISE EXCEPTION 'oak_assessment_training_overlap' USING ERRCODE='23P01';
    END IF;
  ELSE
    IF TG_TABLE_NAME='trial_slots' THEN
      IF NOT NEW.active AND NOT EXISTS(SELECT 1 FROM public.registration_trial_choices c JOIN public.registration_applications a ON a.id=c.application_id WHERE c.slot_id=NEW.id AND a.status IN ('NEW','FREE_TRIAL_SCHEDULED') AND a."currentUserId" IS NOT NULL) THEN RETURN NEW; END IF;
      start_at:=NEW.starts_at; end_at:=NEW.ends_at;
    ELSE
      start_at:=NEW."startsAt"; end_at:=NEW."endsAt";
    END IF;
    IF EXISTS(SELECT 1 FROM public.group_training_sessions s WHERE s.state<>'CANCELLED'
      AND s."startsAt"<end_at AND start_at<s."endsAt") THEN
      RAISE EXCEPTION 'oak_assessment_training_overlap' USING ERRCODE='23P01';
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

COMMIT;
