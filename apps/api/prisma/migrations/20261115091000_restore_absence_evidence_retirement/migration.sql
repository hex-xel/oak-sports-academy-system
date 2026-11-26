-- Restore unattached Ready evidence retirement while retaining redemption guards.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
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
  IF TG_OP='UPDATE' AND OLD.state='REDEEMED' THEN
   RAISE EXCEPTION 'Redeemed medical credit is terminal' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND NEW.state='REDEEMED' AND (OLD.state<>'AVAILABLE' OR
   (to_jsonb(NEW)-ARRAY['state','version','updatedAt']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','version','updatedAt'])) THEN
   RAISE EXCEPTION 'Only available credit may be redeemed without changing its source' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' AND (NEW.version<>1 OR NEW.state<>'AVAILABLE') THEN
   RAISE EXCEPTION 'Initial available credit required' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND ((to_jsonb(NEW)-ARRAY['episodeId','sourceDecisionId','state','version','updatedAt']) IS DISTINCT FROM
   (to_jsonb(OLD)-ARRAY['episodeId','sourceDecisionId','state','version','updatedAt']) OR NEW.version::bigint<>OLD.version::bigint+1) THEN
   RAISE EXCEPTION 'Immutable medical credit source' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.absence_decisions d WHERE d.id=NEW."sourceDecisionId" AND d.decision='APPROVE_MEDICAL') THEN
   RAISE EXCEPTION 'Medical approval required' USING ERRCODE='23514';
  END IF;
  IF NEW.state IN('AVAILABLE','REDEEMED') AND NOT EXISTS(SELECT 1 FROM public.attendance_records a
   JOIN public.absence_decisions d ON d.id=NEW."sourceDecisionId"
   JOIN public.absence_requests r ON r.id=d."requestId"
   WHERE a.id=NEW."attendanceId" AND a.mark='ABSENT' AND a.debit=1 AND a."absenceEpisodeId"=NEW."episodeId" AND r.state='APPROVED' AND r."supersededAt" IS NULL) THEN
   RAISE EXCEPTION 'Current consumed medical absence required' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $fn$;
COMMIT;
