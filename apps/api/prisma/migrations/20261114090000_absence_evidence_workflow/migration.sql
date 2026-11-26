-- T017: private staged absence images only. No explanation/decision/credit mutation.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
-- Ready evidence may be retired only while unattached. Source metadata and submitted history stay immutable.
CREATE OR REPLACE FUNCTION public.oak_guard_absence_projection() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE previous public.absence_requests%ROWTYPE;
BEGIN
 IF TG_TABLE_NAME='absence_evidence' THEN
  IF TG_OP='UPDATE' AND ((to_jsonb(NEW)-ARRAY['state','cleanupPending','readyAt']) IS DISTINCT FROM
   (to_jsonb(OLD)-ARRAY['state','cleanupPending','readyAt']) OR (OLD.state<>'PENDING' AND
    (NEW.state<>OLD.state OR NEW."readyAt" IS DISTINCT FROM OLD."readyAt") AND NOT
    (OLD.state='READY' AND NEW.state='FAILED' AND NEW."readyAt" IS NULL AND NEW."cleanupPending" AND
     NOT EXISTS(SELECT 1 FROM public.absence_requests WHERE "evidenceId"=OLD.id)))) THEN
   RAISE EXCEPTION 'Immutable evidence source' USING ERRCODE='23514';
  END IF;
 ELSIF TG_TABLE_NAME='absence_requests' THEN
  IF TG_OP='UPDATE' AND ((to_jsonb(NEW)-ARRAY['state','supersededAt']) IS DISTINCT FROM
   (to_jsonb(OLD)-ARRAY['state','supersededAt']) OR (OLD.state<>'PENDING' AND NEW.state<>OLD.state) OR
   (OLD."supersededAt" IS NOT NULL AND NEW."supersededAt" IS DISTINCT FROM OLD."supersededAt")) THEN
   RAISE EXCEPTION 'Immutable submitted reason' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' AND NEW."evidenceId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.absence_evidence e WHERE e.id=NEW."evidenceId" AND e.state='READY' AND NOT e."cleanupPending") THEN
   RAISE EXCEPTION 'Ready evidence required' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN
   IF NEW.state<>'PENDING' OR NEW."supersededAt" IS NOT NULL OR NOT EXISTS(SELECT 1 FROM public.attendance_records a
    WHERE a.id=NEW."attendanceId" AND a.mark='ABSENT' AND a."absenceEpisodeId"=NEW."episodeId") THEN
    RAISE EXCEPTION 'Current absence required' USING ERRCODE='23514';
   END IF;
   SELECT * INTO previous FROM public.absence_requests WHERE "attendanceId"=NEW."attendanceId" AND "episodeId"=NEW."episodeId" ORDER BY version DESC LIMIT 1;
   IF (previous.id IS NULL AND NEW.version<>1) OR (previous.id IS NOT NULL AND
    (previous.state<>'REJECTED' OR previous."supersededAt" IS NOT NULL OR NEW.version<>previous.version+1)) THEN
    RAISE EXCEPTION 'Rejected version required for resubmission' USING ERRCODE='23514';
   END IF;
  END IF;
  IF TG_OP='UPDATE' AND NEW.state<>OLD.state AND NOT EXISTS(SELECT 1 FROM public.absence_decisions d WHERE d."requestId"=NEW.id
   AND ((NEW.state='APPROVED' AND d.decision='APPROVE_MEDICAL') OR (NEW.state='REJECTED' AND d.decision='REJECT'))) THEN
   RAISE EXCEPTION 'Recorded decision required' USING ERRCODE='23514';
  END IF;
 ELSE
  IF TG_OP='INSERT' AND (NEW.version<>1 OR NEW.state<>'AVAILABLE') THEN RAISE EXCEPTION 'Initial available credit required' USING ERRCODE='23514'; END IF;
  IF TG_OP='UPDATE' AND ((to_jsonb(NEW)-ARRAY['episodeId','sourceDecisionId','state','version','updatedAt']) IS DISTINCT FROM
   (to_jsonb(OLD)-ARRAY['episodeId','sourceDecisionId','state','version','updatedAt']) OR NEW.version<>OLD.version+1) THEN
   RAISE EXCEPTION 'Immutable medical credit source' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.absence_decisions d WHERE d.id=NEW."sourceDecisionId" AND d.decision='APPROVE_MEDICAL') THEN
   RAISE EXCEPTION 'Medical approval required' USING ERRCODE='23514'; END IF;
  IF NEW.state='AVAILABLE' AND NOT EXISTS(SELECT 1 FROM public.attendance_records a
   JOIN public.absence_decisions d ON d.id=NEW."sourceDecisionId" JOIN public.absence_requests r ON r.id=d."requestId"
   WHERE a.id=NEW."attendanceId" AND a.mark='ABSENT' AND a.debit=1 AND a."absenceEpisodeId"=NEW."episodeId" AND r.state='APPROVED' AND r."supersededAt" IS NULL) THEN
   RAISE EXCEPTION 'Current consumed medical absence required' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $fn$;
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;

CREATE FUNCTION public.oak_absence_evidence_stage(p_mode TEXT,p_attendance UUID,p_operation UUID,p_version INTEGER,p_hash TEXT,p_meta JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID; a public.attendance_records%ROWTYPE; e public.absence_evidence%ROWTYPE;
 op public.absence_operations%ROWTYPE; evidence_id UUID; checked TIMESTAMPTZ:=clock_timestamp(); current_source BOOLEAN;
BEGIN
 actor:=public.oak_current_user_id();
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT') THEN RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501'; END IF;
 IF p_mode IS NULL OR p_mode NOT IN('authorize','prepare','ready','status','cleanup','cleaned') OR p_attendance IS NULL OR p_operation IS NULL OR p_version IS NULL OR p_version<1 THEN
  RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 SELECT * INTO a FROM public.attendance_records WHERE id=p_attendance AND "studentId"=actor;
 IF a.id IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 -- Match marking's package-before-attendance order. The package lock also serializes own upload quotas.
 PERFORM 1 FROM public.package_entitlements WHERE id=a."entitlementId" AND "userId"=actor FOR UPDATE;
 SELECT * INTO a FROM public.attendance_records WHERE id=p_attendance AND "studentId"=actor FOR UPDATE;
 PERFORM pg_advisory_xact_lock(hashtextextended('absence-evidence:'||p_operation::text,0));
 SELECT * INTO op FROM public.absence_operations WHERE "operationId"=p_operation;
 IF op."operationId" IS NOT NULL AND (op."actorId"<>actor OR op.kind<>'EVIDENCE' OR op."targetId"<>a.id OR
  (op.receipt->>'attendanceVersion') IS DISTINCT FROM p_version::text) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 SELECT * INTO e FROM public.absence_evidence WHERE "operationId"=p_operation AND "studentId"=actor FOR UPDATE;
 current_source:=a.mark='ABSENT' AND a.version=p_version AND a."absenceEpisodeId" IS NOT NULL AND
  (e.id IS NULL OR e."episodeId"=a."absenceEpisodeId");
 IF p_mode='authorize' THEN
  IF NOT current_source OR (e.id IS NOT NULL AND (e."cleanupPending" OR e.state='FAILED')) OR
    (e.id IS NULL AND (EXISTS(SELECT 1 FROM public.absence_requests WHERE "attendanceId"=a.id AND "episodeId"=a."absenceEpisodeId" AND state<>'REJECTED' AND "supersededAt" IS NULL) OR
     (SELECT count(*) FROM public.absence_evidence WHERE "studentId"=actor AND "createdAt">checked-INTERVAL '1 day')>=10)) THEN
    RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  RETURN jsonb_build_object('outcome','OK');
 END IF;
 IF p_mode IN('prepare','ready') THEN
  IF NOT current_source OR p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  IF op."operationId" IS NOT NULL AND op."requestHash"<>p_hash THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 END IF;
 IF p_mode='prepare' AND e.id IS NULL THEN
  IF op."operationId" IS NOT NULL OR p_meta IS NULL OR jsonb_typeof(p_meta)<>'object' OR
   (SELECT count(*) FROM jsonb_object_keys(p_meta))<>5 OR coalesce(p_meta->>'mimeType','') NOT IN('image/png','image/jpeg') OR
   coalesce(p_meta->>'checksum','') !~ '^[0-9a-f]{64}$' OR coalesce(p_meta->>'byteSize','') !~ '^\d{4,7}$' OR
   coalesce(p_meta->>'width','') !~ '^\d{3,4}$' OR coalesce(p_meta->>'height','') !~ '^\d{3,4}$' THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  IF (p_meta->>'byteSize')::integer NOT BETWEEN 5120 AND 5242880 OR (p_meta->>'width')::integer NOT BETWEEN 400 AND 8192 OR
   (p_meta->>'height')::integer NOT BETWEEN 400 AND 8192 OR (p_meta->>'width')::bigint*(p_meta->>'height')::bigint>16000000 OR
   EXISTS(SELECT 1 FROM public.absence_requests WHERE "attendanceId"=a.id AND "episodeId"=a."absenceEpisodeId" AND state<>'REJECTED' AND "supersededAt" IS NULL) OR
   (SELECT count(*) FROM public.absence_evidence WHERE "studentId"=actor AND "createdAt">checked-INTERVAL '1 day')>=10 THEN
   RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  evidence_id:=gen_random_uuid();
  INSERT INTO public.absence_operations("operationId","actorId",kind,"targetId","requestHash",receipt)
   VALUES(p_operation,actor,'EVIDENCE',a.id,p_hash,jsonb_build_object('evidenceId',evidence_id,'attendanceVersion',p_version));
  INSERT INTO public.absence_evidence(id,"operationId","attendanceId","studentId","entitlementId","episodeId","objectKey","mimeType","byteSize",checksum,width,height)
   VALUES(evidence_id,p_operation,a.id,actor,a."entitlementId",a."absenceEpisodeId",'absence/'||actor::text||'/'||evidence_id::text||CASE WHEN p_meta->>'mimeType'='image/png' THEN '.png' ELSE '.jpg' END,
    p_meta->>'mimeType',(p_meta->>'byteSize')::integer,p_meta->>'checksum',(p_meta->>'width')::integer,(p_meta->>'height')::integer) RETURNING * INTO e;
 ELSIF p_mode='prepare' THEN
  IF e.state<>'READY' OR e."cleanupPending" THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 ELSIF p_mode='ready' THEN
  IF e.id IS NULL OR e."cleanupPending" OR e.state='FAILED' OR (e.state='PENDING' AND e."createdAt"<checked-INTERVAL '1 minute') THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  IF e.state='PENDING' THEN
   UPDATE public.absence_evidence SET state='READY',"readyAt"=checked WHERE id=e.id RETURNING * INTO e;
  END IF;
 ELSIF p_mode IN('cleanup','cleaned') THEN
  IF e.id IS NULL OR EXISTS(SELECT 1 FROM public.absence_requests WHERE "evidenceId"=e.id) THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
  IF p_mode='cleanup' THEN
   UPDATE public.absence_evidence SET "cleanupPending"=true,state='FAILED',"readyAt"=NULL WHERE id=e.id RETURNING * INTO e;
  ELSIF e."cleanupPending" AND e."createdAt"<=checked-INTERVAL '2 minutes' THEN
   -- Acknowledge a successful exact deletion after a quiescence window. Retain the Failed tombstone
   -- and allow repeating deletion: a provider timeout is not proof of remote atomic cancellation.
   UPDATE public.absence_evidence SET "cleanupPending"=false WHERE id=e.id RETURNING * INTO e;
  END IF;
 ELSIF p_mode<>'status' THEN RETURN jsonb_build_object('outcome','CONFLICT');
 END IF;
 IF e.id IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 RETURN jsonb_build_object('outcome','OK','id',e.id,'key',e."objectKey",'mimeType',e."mimeType",'byteSize',e."byteSize",'checksum',e.checksum,
  'state',e.state,'cleanupPending',e."cleanupPending",'usable',current_source AND e.state='READY' AND NOT e."cleanupPending",
  'canFinishCleanup',e."createdAt"<=checked-INTERVAL '2 minutes');
END $fn$;

CREATE FUNCTION public.oak_absence_evidence_view(p_id UUID,p_audience TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID; actor_role TEXT; e public.absence_evidence%ROWTYPE;
BEGIN
 actor:=public.oak_current_user_id(); SELECT role::text INTO actor_role FROM public.users WHERE id=actor;
 IF p_audience NOT IN('STUDENT','ADMIN') OR actor_role IS DISTINCT FROM p_audience THEN RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501'; END IF;
 SELECT * INTO e FROM public.absence_evidence WHERE id=p_id AND (p_audience='ADMIN' OR "studentId"=actor);
 IF e.id IS NULL OR e.state<>'READY' OR e."cleanupPending" OR
  (p_audience='ADMIN' AND NOT EXISTS(SELECT 1 FROM public.absence_requests WHERE "evidenceId"=e.id)) OR
  (NOT EXISTS(SELECT 1 FROM public.absence_requests WHERE "evidenceId"=e.id) AND NOT EXISTS(SELECT 1 FROM public.attendance_records a
    WHERE a.id=e."attendanceId" AND a.mark='ABSENT' AND a."absenceEpisodeId"=e."episodeId")) THEN
  RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 RETURN jsonb_build_object('outcome','OK','id',e.id,'key',e."objectKey",'mimeType',e."mimeType",'byteSize',e."byteSize",'checksum',e.checksum,
  'state',e.state,'cleanupPending',false,'usable',true,'canFinishCleanup',false);
END $fn$;
REVOKE ALL ON FUNCTION public.oak_absence_evidence_stage(TEXT,UUID,UUID,INTEGER,TEXT,JSONB),public.oak_absence_evidence_view(UUID,TEXT) FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_absence_evidence_stage(TEXT,UUID,UUID,INTEGER,TEXT,JSONB),public.oak_absence_evidence_view(UUID,TEXT) FROM %I',r); END IF;
 END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION public.oak_absence_evidence_stage(TEXT,UUID,UUID,INTEGER,TEXT,JSONB),public.oak_absence_evidence_view(UUID,TEXT) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
COMMIT;
