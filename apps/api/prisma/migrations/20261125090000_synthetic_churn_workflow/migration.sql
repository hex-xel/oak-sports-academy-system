-- Isolated synthetic scenarios: never references actual Student identities or training records.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
CREATE TABLE public.synthetic_churn_scenarios(id text PRIMARY KEY CHECK(id~'^SYN-[0-9]{3}$'),source jsonb NOT NULL CHECK(jsonb_typeof(source)='object'));
CREATE TABLE public.synthetic_churn_events(
 operation_id uuid PRIMARY KEY,scenario_id text NOT NULL REFERENCES public.synthetic_churn_scenarios(id),
 actor_id uuid NOT NULL REFERENCES public.users(id),version integer NOT NULL CHECK(version>0),
 request_hash text NOT NULL CHECK(request_hash~'^[0-9a-f]{64}$'),receipt jsonb NOT NULL CHECK(jsonb_typeof(receipt)='object'),
 UNIQUE(scenario_id,version));
ALTER TABLE public.synthetic_churn_scenarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.synthetic_churn_scenarios FORCE ROW LEVEL SECURITY;
ALTER TABLE public.synthetic_churn_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.synthetic_churn_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.synthetic_churn_scenarios,public.synthetic_churn_events FROM PUBLIC,oak_runtime,oak_enrollment_owner;
GRANT SELECT,INSERT ON public.synthetic_churn_scenarios,public.synthetic_churn_events TO oak_enrollment_owner;
CREATE POLICY churn_scenarios_internal ON public.synthetic_churn_scenarios TO oak_enrollment_owner USING(true) WITH CHECK(true);
CREATE POLICY churn_events_internal ON public.synthetic_churn_events TO oak_enrollment_owner USING(true) WITH CHECK(true);
CREATE TRIGGER synthetic_churn_history BEFORE UPDATE OR DELETE ON public.synthetic_churn_events FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_history();
INSERT INTO public.synthetic_churn_scenarios(id,source) VALUES
('SYN-001','{"id": "SYN-001", "name": "Synthetic Student 01", "program": "Module 1", "grantedSessions": 10, "attendance": ["Present", "Present", "Absent", "Present"], "datasetVersion": "synthetic-history-v1"}'::jsonb),
('SYN-002','{"id": "SYN-002", "name": "Synthetic Student 02", "program": "Module 2", "grantedSessions": 10, "attendance": ["Present", "Absent", "Absent", "Absent", "Absent", "Absent"], "datasetVersion": "synthetic-history-v1"}'::jsonb),
('SYN-003','{"id": "SYN-003", "name": "Synthetic Student 03", "program": "Regular", "grantedSessions": 10, "attendance": ["Present", "Present", "Present", "Present", "Present", "Present", "Present", "Absent", "Absent"], "datasetVersion": "synthetic-history-v1"}'::jsonb),
('SYN-004','{"id": "SYN-004", "name": "Synthetic Student 04", "program": "Elite", "grantedSessions": 10, "attendance": ["Present", "Present", "Present", "Present"], "datasetVersion": "synthetic-history-v1"}'::jsonb),
('SYN-005','{"id": "SYN-005", "name": "Synthetic Student 05", "program": "Module 1", "grantedSessions": 10, "attendance": ["Present", "Absent", "Excused"], "datasetVersion": "synthetic-history-v1"}'::jsonb),
('SYN-006','{"id": "SYN-006", "name": "Synthetic Student 06", "program": "Regular", "grantedSessions": 10, "attendance": ["Absent", "Absent", "Absent", "Absent"], "datasetVersion": "synthetic-history-v1"}'::jsonb),
('SYN-007','{"id": "SYN-007", "name": "Synthetic Student 07", "program": "Elite", "grantedSessions": 10, "attendance": ["Present", "Present", "Absent"], "datasetVersion": "synthetic-history-v1"}'::jsonb),
('SYN-008','{"id": "SYN-008", "name": "Synthetic Student 08", "program": "Module 2", "grantedSessions": 10, "attendance": ["Present", "Present", "Present", "Present", "Present", "Present", "Present", "Present", "Present", "Present"], "datasetVersion": "synthetic-history-v1"}'::jsonb),
('SYN-009','{"id": "SYN-009", "name": "Synthetic Student 09", "program": "Regular", "grantedSessions": 10, "attendance": ["Present", "Present"], "datasetVersion": "synthetic-history-v1"}'::jsonb),
('SYN-010','{"id": "SYN-010", "name": "Synthetic Student 10", "program": "Module 1", "grantedSessions": 10, "attendance": ["Present", "Absent", "Absent", "Absent"], "datasetVersion": "synthetic-history-v1"}'::jsonb),
('SYN-011','{"id": "SYN-011", "name": "Synthetic Student 11", "program": "Elite", "grantedSessions": 10, "attendance": ["Present", "Absent", "Present", "Absent", "Present"], "datasetVersion": "synthetic-history-v1"}'::jsonb),
('SYN-012','{"id": "SYN-012", "name": "Synthetic Student 12", "program": "Module 2", "grantedSessions": 10, "attendance": ["Present", "Present", "Present", "Present", "Present", "Present", "Absent", "Absent", "Absent"], "datasetVersion": "synthetic-history-v1"}'::jsonb);
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_synthetic_churn_read() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); result jsonb;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 SELECT coalesce(jsonb_agg(s.source||jsonb_build_object('version',coalesce(e.version,0),'history',coalesce(e.history,'[]'::jsonb),'historyTruncated',coalesce(e.version,0)>50) ORDER BY s.id),'[]') INTO result
 FROM public.synthetic_churn_scenarios s LEFT JOIN LATERAL(
 SELECT max(version) AS version,jsonb_agg(receipt ORDER BY version DESC) AS history FROM(
 (SELECT version,receipt FROM public.synthetic_churn_events WHERE scenario_id=s.id ORDER BY version DESC LIMIT 50)
 UNION SELECT version,receipt FROM public.synthetic_churn_events WHERE scenario_id=s.id AND version=(SELECT max(version) FROM public.synthetic_churn_events WHERE scenario_id=s.id AND receipt->>'kind'='ASSESS')) limited) e ON true;
 RETURN result;
END $fn$;
-- Frozen artifact from the Gini learner and twelve labeled v1 rows; SQL verifies API snapshots.
CREATE FUNCTION public.oak_synthetic_churn_assessment(p_id text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE source jsonb; mark text; streak integer:=0; used integer:=0; remaining integer; inputs jsonb;
 node jsonb:='{"feature":"consecutiveAbsences","threshold":1.5,"left":{"atRisk":false,"samples":4},"right":{"feature":"consecutiveAbsences","threshold":3.5,"left":{"feature":"remainingSessions","threshold":3.5,"left":{"atRisk":true,"samples":2},"right":{"atRisk":false,"samples":2}},"right":{"atRisk":true,"samples":4}}}';
 path jsonb:='[]'; feature text; count integer; cutoff numeric; left_branch boolean; risk boolean;
BEGIN
 SELECT s.source INTO source FROM public.synthetic_churn_scenarios s WHERE s.id=p_id;
 IF source IS NULL THEN RETURN NULL; END IF;
 FOR mark IN SELECT jsonb_array_elements_text(source->'attendance') LOOP
  IF mark<>'Excused' THEN used:=used+1; END IF;
  streak:=CASE WHEN mark='Absent' THEN streak+1 ELSE 0 END;
 END LOOP;
 remaining:=(source->>'grantedSessions')::integer-used;
 inputs:=jsonb_build_object('consecutiveAbsences',streak,'remainingSessions',remaining);
 WHILE NOT (node ? 'atRisk') LOOP
  feature:=node->>'feature';count:=(inputs->>feature)::integer;cutoff:=(node->>'threshold')::numeric;left_branch:=count<=cutoff;
  path:=path||jsonb_build_array((CASE feature WHEN 'consecutiveAbsences' THEN 'Consecutive absences' ELSE 'Remaining sessions' END)||': '||count::text||' '||(CASE WHEN left_branch THEN '<=' ELSE '>' END)||' '||cutoff::text);
  node:=CASE WHEN left_branch THEN node->'left' ELSE node->'right' END;
 END LOOP;
 risk:=(node->>'atRisk')::boolean;
 RETURN jsonb_build_object('modelVersion','synthetic-cart-v1','trainingSamples',12,'inputs',inputs,'classification',CASE WHEN risk THEN 'At risk' ELSE 'Low risk' END,'path',path,'suggestion',CASE WHEN risk THEN 'Review missed classes and discuss support for returning to training.' ELSE 'Continue regular attendance check-ins.' END);
END $fn$;
CREATE FUNCTION public.oak_synthetic_churn_write(p_id text,p_operation uuid,p_version integer,p_payload jsonb,p_confirmed boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); prior public.synthetic_churn_events; latest integer; receipt jsonb;
 digest text; saved timestamptz(3); head text; audit_digest text;
BEGIN
 PERFORM 1 FROM public.users WHERE id=actor AND role='ADMIN' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_operation IS NULL OR p_version IS NULL OR p_version<0 OR p_version>=2147483647 OR p_confirmed IS DISTINCT FROM true
  OR p_payload IS NULL OR jsonb_typeof(p_payload)<>'object' OR octet_length(p_payload::text)>8192
  OR coalesce(p_payload->>'kind','') NOT IN('ASSESS','FOLLOW_UP') THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('synthetic-churn-operation:'||p_operation::text,0));
 digest:=encode(sha256(convert_to(jsonb_build_object('id',p_id,'version',p_version,'payload',p_payload)::text,'UTF8')),'hex');
 SELECT * INTO prior FROM public.synthetic_churn_events WHERE operation_id=p_operation;
 IF FOUND THEN
  IF prior.actor_id=actor AND prior.request_hash=digest THEN RETURN jsonb_build_object('outcome','OK','receipt',prior.receipt); END IF;
  RETURN jsonb_build_object('outcome','CONFLICT');
 END IF;
 PERFORM 1 FROM public.synthetic_churn_scenarios WHERE id=p_id FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 SELECT coalesce(max(version),0) INTO latest FROM public.synthetic_churn_events WHERE scenario_id=p_id;
 IF latest<>p_version THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 IF p_payload->>'kind'='ASSESS' THEN
  IF p_payload->'assessment' IS DISTINCT FROM public.oak_synthetic_churn_assessment(p_id) THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 ELSE
  IF coalesce(p_payload->>'status','') NOT IN('Open','Contacted','Resolved') OR length(coalesce(p_payload->>'note',''))>1000
   OR NOT EXISTS(SELECT 1 FROM public.synthetic_churn_events WHERE scenario_id=p_id AND version=(p_payload->>'assessmentVersion')::integer AND receipt->>'kind'='ASSESS')
   OR (p_payload->>'assessmentVersion')::integer IS DISTINCT FROM (SELECT max(version) FROM public.synthetic_churn_events WHERE scenario_id=p_id AND receipt->>'kind'='ASSESS') THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 END IF;
 head:=public.oak_audit_head();saved:=clock_timestamp();
 receipt:=jsonb_build_object('operationId',p_operation,'scenarioId',p_id,'version',latest+1,'kind',p_payload->>'kind',
 'assessment',p_payload->'assessment','status',p_payload->'status','note',p_payload->'note','assessmentVersion',p_payload->'assessmentVersion',
 'recordedAt',to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
 INSERT INTO public.synthetic_churn_events VALUES(p_operation,p_id,actor,latest+1,digest,receipt);
 audit_digest:=encode(sha256(convert_to(head||to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||actor::text||'SYNTHETIC_CHURN_RECORDED'||'SyntheticChurn'||p_id||digest,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash") VALUES(gen_random_uuid(),saved,actor,'SYNTHETIC_CHURN_RECORDED','SyntheticChurn',p_id,digest,head,audit_digest);
 RETURN jsonb_build_object('outcome','OK','receipt',receipt);
END $fn$;
CREATE FUNCTION public.oak_synthetic_churn_operation(p_operation uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); result jsonb;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 SELECT receipt INTO result FROM public.synthetic_churn_events WHERE operation_id=p_operation AND actor_id=actor;
 RETURN jsonb_build_object('receipt',result);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_synthetic_churn_assessment(text) FROM PUBLIC,oak_runtime;
REVOKE ALL ON FUNCTION public.oak_synthetic_churn_read(),public.oak_synthetic_churn_write(text,uuid,integer,jsonb,boolean),public.oak_synthetic_churn_operation(uuid) FROM PUBLIC,oak_runtime;
GRANT EXECUTE ON FUNCTION public.oak_synthetic_churn_read(),public.oak_synthetic_churn_write(text,uuid,integer,jsonb,boolean),public.oak_synthetic_churn_operation(uuid) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE principal text; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON public.synthetic_churn_scenarios,public.synthetic_churn_events FROM %I',principal);
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_synthetic_churn_assessment(text) FROM %I',principal);
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_synthetic_churn_read(),public.oak_synthetic_churn_write(text,uuid,integer,jsonb,boolean),public.oak_synthetic_churn_operation(uuid) FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
