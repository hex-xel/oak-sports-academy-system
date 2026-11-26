-- Distinguish the local result from immutable event receipt columns.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE OR REPLACE FUNCTION public.oak_synthetic_churn_write(p_id text,p_operation uuid,p_version integer,p_payload jsonb,p_confirmed boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); prior public.synthetic_churn_events; latest integer; result_receipt jsonb;
 digest text; saved timestamptz(3); head text; audit_digest text;
BEGIN
 PERFORM 1 FROM public.users WHERE id=actor AND role='ADMIN' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_operation IS NULL OR p_version IS NULL OR p_version<0 OR p_version>=2147483647 OR p_confirmed IS DISTINCT FROM true
  OR p_payload IS NULL OR jsonb_typeof(p_payload)<>'object' OR octet_length(p_payload::text)>8192
  OR coalesce(p_payload->>'kind','') NOT IN('ASSESS','FOLLOW_UP') THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('synthetic-churn-operation:'||p_operation::text,0));
 digest:=encode(sha256(convert_to(jsonb_build_object('id',p_id,'version',p_version,'payload',p_payload)::text,'UTF8')),'hex');
 SELECT e.* INTO prior FROM public.synthetic_churn_events e WHERE e.operation_id=p_operation;
 IF FOUND THEN
  IF prior.actor_id=actor AND prior.request_hash=digest THEN RETURN jsonb_build_object('outcome','OK','receipt',prior.receipt); END IF;
  RETURN jsonb_build_object('outcome','CONFLICT');
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('synthetic-churn-scenario:'||p_id,0));
 PERFORM 1 FROM public.synthetic_churn_scenarios s WHERE s.id=p_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 SELECT coalesce(max(e.version),0) INTO latest FROM public.synthetic_churn_events e WHERE e.scenario_id=p_id;
 IF latest<>p_version THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 IF p_payload->>'kind'='ASSESS' THEN
  IF p_payload->'assessment' IS DISTINCT FROM public.oak_synthetic_churn_assessment(p_id) THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 ELSE
  IF coalesce(p_payload->>'status','') NOT IN('Open','Contacted','Resolved') OR length(coalesce(p_payload->>'note',''))>1000
   OR NOT EXISTS(SELECT 1 FROM public.synthetic_churn_events e WHERE e.scenario_id=p_id AND e.version=(p_payload->>'assessmentVersion')::integer AND e.receipt->>'kind'='ASSESS')
   OR (p_payload->>'assessmentVersion')::integer IS DISTINCT FROM (SELECT max(e.version) FROM public.synthetic_churn_events e WHERE e.scenario_id=p_id AND e.receipt->>'kind'='ASSESS') THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 END IF;
 head:=public.oak_audit_head();saved:=clock_timestamp();
 result_receipt:=jsonb_build_object('operationId',p_operation,'scenarioId',p_id,'version',latest+1,'kind',p_payload->>'kind',
 'assessment',p_payload->'assessment','status',p_payload->'status','note',p_payload->'note','assessmentVersion',p_payload->'assessmentVersion',
 'recordedAt',to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
 INSERT INTO public.synthetic_churn_events VALUES(p_operation,p_id,actor,latest+1,digest,result_receipt);
 audit_digest:=encode(sha256(convert_to(head||to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||actor::text||'SYNTHETIC_CHURN_RECORDED'||'SyntheticChurn'||p_id||digest,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash") VALUES(gen_random_uuid(),saved,actor,'SYNTHETIC_CHURN_RECORDED','SyntheticChurn',p_id,digest,head,audit_digest);
 RETURN jsonb_build_object('outcome','OK','receipt',result_receipt);
END $fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
