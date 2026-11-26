BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;
CREATE OR REPLACE FUNCTION public.oak_trial_slot_change(p_slot uuid,p_operation uuid,p_version integer,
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
  IF public.oak_trial_slot_is_locked(p_slot) AND (
    affected=0 OR p_start IS DISTINCT FROM slot.starts_at+interval '168 hours'
    OR p_end IS DISTINCT FROM slot.ends_at+interval '168 hours'
    OR p_capacity IS DISTINCT FROM slot.capacity OR p_active IS DISTINCT FROM slot.active) THEN
    RETURN QUERY SELECT 'LOCKED'::text,NULL::integer,NULL::uuid[]; RETURN;
  END IF;
  IF public.oak_trial_slot_is_locked(p_slot) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));
    IF EXISTS(SELECT 1 FROM public.trial_slots s WHERE s.id<>p_slot AND
      (s.active OR EXISTS(SELECT 1 FROM public.registration_trial_choices c JOIN public.registration_applications a ON a.id=c.application_id
        WHERE c.slot_id=s.id AND a."currentUserId" IS NOT NULL AND a.status IN('NEW','FREE_TRIAL_SCHEDULED')))
      AND s.starts_at<p_end AND p_start<s.ends_at)
      OR EXISTS(SELECT 1 FROM public.trial_assessments t JOIN public.registration_applications a ON a.id=t."applicationId"
        WHERE a.status='FREE_TRIAL_SCHEDULED' AND t."startsAt"<p_end AND p_start<t."endsAt"
        AND NOT EXISTS(SELECT 1 FROM public.registration_trial_choices c WHERE c.application_id=a.id AND c.slot_id=p_slot)) THEN
      RAISE EXCEPTION 'Trial move overlaps an assessment' USING ERRCODE='23P01';
    END IF;
  END IF;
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
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;
COMMIT;
