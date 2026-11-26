-- Feature006 T005: private medical staging/history; no callable workflow or renewal redemption.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
CREATE TABLE public.absence_operations (
 "operationId" UUID PRIMARY KEY,"actorId" UUID NOT NULL,kind VARCHAR(10) NOT NULL CHECK(kind IN('EVIDENCE','SUBMIT','DECIDE')),
 "targetId" UUID NOT NULL,"requestHash" VARCHAR(64) NOT NULL CHECK("requestHash" ~ '^[0-9a-f]{64}$'),
 receipt JSONB NOT NULL CHECK(jsonb_typeof(receipt)='object' AND octet_length(receipt::text)<=16384),
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),UNIQUE("operationId","actorId")
);
CREATE INDEX "absence_operations_actorId_createdAt_idx" ON public.absence_operations("actorId","createdAt");
CREATE TABLE public.absence_evidence (
 id UUID PRIMARY KEY,"operationId" UUID NOT NULL UNIQUE,"attendanceId" UUID NOT NULL,"studentId" UUID NOT NULL,
 "entitlementId" UUID NOT NULL,"episodeId" UUID NOT NULL,"objectKey" TEXT NOT NULL UNIQUE,
 "mimeType" VARCHAR(10) NOT NULL CHECK("mimeType" IN('image/jpeg','image/png')),
 "byteSize" INTEGER NOT NULL CHECK("byteSize" BETWEEN 5120 AND 5242880),checksum CHAR(64) NOT NULL CHECK(checksum ~ '^[0-9a-f]{64}$'),
 width INTEGER NOT NULL,height INTEGER NOT NULL,
 state VARCHAR(7) NOT NULL DEFAULT 'PENDING' CHECK(state IN('PENDING','READY','FAILED')),
 "cleanupPending" BOOLEAN NOT NULL DEFAULT false,"createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),"readyAt" TIMESTAMPTZ(3),
 CONSTRAINT absence_evidence_geometry CHECK(width BETWEEN 400 AND 8192 AND height BETWEEN 400 AND 8192 AND width::bigint*height<=16000000),
 CONSTRAINT absence_evidence_ready CHECK((state='READY')=("readyAt" IS NOT NULL)),
 CONSTRAINT absence_evidence_key CHECK("objectKey"='absence/'||"studentId"::text||'/'||id::text||CASE WHEN "mimeType"='image/png' THEN '.png' ELSE '.jpg' END),
 CONSTRAINT absence_evidence_source FOREIGN KEY("attendanceId","entitlementId","studentId") REFERENCES public.attendance_records(id,"entitlementId","studentId") ON DELETE RESTRICT,
 CONSTRAINT absence_evidence_operation_owner FOREIGN KEY("operationId","studentId") REFERENCES public.absence_operations("operationId","actorId") ON DELETE RESTRICT,
 CONSTRAINT absence_evidence_identity_key UNIQUE(id,"attendanceId","studentId","episodeId")
);
CREATE INDEX "absence_evidence_attendanceId_entitlementId_studentId_idx" ON public.absence_evidence("attendanceId","entitlementId","studentId");
CREATE INDEX "absence_evidence_studentId_createdAt_id_idx" ON public.absence_evidence("studentId","createdAt",id);
CREATE TABLE public.absence_requests (
 id UUID PRIMARY KEY,"operationId" UUID NOT NULL UNIQUE,"attendanceId" UUID NOT NULL,"studentId" UUID NOT NULL,
 "entitlementId" UUID NOT NULL,"episodeId" UUID NOT NULL,version INTEGER NOT NULL CHECK(version>0),
 explanation VARCHAR(500) NOT NULL CHECK(char_length(explanation) BETWEEN 1 AND 500 AND explanation=btrim(explanation)),
 "evidenceId" UUID UNIQUE,state VARCHAR(8) NOT NULL DEFAULT 'PENDING' CHECK(state IN('PENDING','APPROVED','REJECTED')),
 "supersededAt" TIMESTAMPTZ(3),"createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT absence_request_source FOREIGN KEY("attendanceId","entitlementId","studentId") REFERENCES public.attendance_records(id,"entitlementId","studentId") ON DELETE RESTRICT,
 CONSTRAINT absence_request_operation_owner FOREIGN KEY("operationId","studentId") REFERENCES public.absence_operations("operationId","actorId") ON DELETE RESTRICT,
 CONSTRAINT absence_request_evidence_source FOREIGN KEY("evidenceId","attendanceId","studentId","episodeId") REFERENCES public.absence_evidence(id,"attendanceId","studentId","episodeId") ON DELETE RESTRICT,
 CONSTRAINT absence_request_version_key UNIQUE("attendanceId","episodeId",version),
 CONSTRAINT absence_request_identity_key UNIQUE(id,"attendanceId","studentId","episodeId")
);
CREATE UNIQUE INDEX absence_one_current_pending ON public.absence_requests("attendanceId") WHERE state='PENDING' AND "supersededAt" IS NULL;
CREATE INDEX "absence_requests_attendanceId_entitlementId_studentId_idx" ON public.absence_requests("attendanceId","entitlementId","studentId");
CREATE INDEX "absence_requests_studentId_createdAt_id_idx" ON public.absence_requests("studentId","createdAt",id);
CREATE INDEX "absence_requests_state_createdAt_id_idx" ON public.absence_requests(state,"createdAt",id);
CREATE TABLE public.absence_decisions (
 id UUID PRIMARY KEY,"requestId" UUID NOT NULL UNIQUE,"attendanceId" UUID NOT NULL,"studentId" UUID NOT NULL,"episodeId" UUID NOT NULL,
 "operationId" UUID NOT NULL UNIQUE,"actorId" UUID NOT NULL,"expectedAttendanceVersion" INTEGER NOT NULL CHECK("expectedAttendanceVersion">0),
 decision VARCHAR(15) NOT NULL CHECK(decision IN('APPROVE_MEDICAL','REJECT')),
 reason VARCHAR(300) NOT NULL CHECK(char_length(reason) BETWEEN 1 AND 300 AND reason=btrim(reason)),"createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT absence_decision_request_source FOREIGN KEY("requestId","attendanceId","studentId","episodeId") REFERENCES public.absence_requests(id,"attendanceId","studentId","episodeId") ON DELETE RESTRICT,
 CONSTRAINT absence_decision_operation_actor FOREIGN KEY("operationId","actorId") REFERENCES public.absence_operations("operationId","actorId") ON DELETE RESTRICT,
 CONSTRAINT absence_decision_identity_key UNIQUE(id,"attendanceId","studentId","episodeId")
);
CREATE INDEX absence_decision_request_idx ON public.absence_decisions("requestId","attendanceId","studentId","episodeId");
CREATE INDEX "absence_decisions_actorId_createdAt_idx" ON public.absence_decisions("actorId","createdAt");
CREATE TABLE public.medical_carry_credits (
 id UUID PRIMARY KEY,"attendanceId" UUID NOT NULL UNIQUE,"studentId" UUID NOT NULL,"entitlementId" UUID NOT NULL,
 "episodeId" UUID NOT NULL,"sourceDecisionId" UUID NOT NULL,amount INTEGER NOT NULL DEFAULT 1 CHECK(amount=1),
 state VARCHAR(9) NOT NULL CHECK(state IN('AVAILABLE','VOID')),version INTEGER NOT NULL CHECK(version>0),
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT medical_credit_source FOREIGN KEY("attendanceId","entitlementId","studentId") REFERENCES public.attendance_records(id,"entitlementId","studentId") ON DELETE RESTRICT,
 CONSTRAINT medical_credit_decision_source FOREIGN KEY("sourceDecisionId","attendanceId","studentId","episodeId") REFERENCES public.absence_decisions(id,"attendanceId","studentId","episodeId") ON DELETE RESTRICT,
 CONSTRAINT medical_credit_identity_key UNIQUE(id,"attendanceId","studentId","entitlementId"),
 CONSTRAINT medical_credit_attendance_owner_key UNIQUE("attendanceId","entitlementId","studentId")
);
CREATE INDEX medical_credit_decision_idx ON public.medical_carry_credits("sourceDecisionId","attendanceId","studentId","episodeId");
CREATE INDEX "medical_carry_credits_entitlementId_studentId_idx" ON public.medical_carry_credits("entitlementId","studentId");
CREATE INDEX "medical_carry_credits_studentId_state_idx" ON public.medical_carry_credits("studentId",state);
CREATE TABLE public.medical_credit_revisions (
 id UUID PRIMARY KEY,"creditId" UUID NOT NULL,"attendanceId" UUID NOT NULL,"studentId" UUID NOT NULL,"entitlementId" UUID NOT NULL,
 "episodeId" UUID NOT NULL,"sourceDecisionId" UUID NOT NULL,version INTEGER NOT NULL CHECK(version>0),
 action VARCHAR(4) NOT NULL CHECK(action IN('EARN','VOID')),"operationId" UUID NOT NULL,"actorId" UUID NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),UNIQUE("creditId",version),
 CONSTRAINT medical_revision_credit_source FOREIGN KEY("creditId","attendanceId","studentId","entitlementId") REFERENCES public.medical_carry_credits(id,"attendanceId","studentId","entitlementId") ON DELETE RESTRICT,
 CONSTRAINT medical_revision_decision_source FOREIGN KEY("sourceDecisionId","attendanceId","studentId","episodeId") REFERENCES public.absence_decisions(id,"attendanceId","studentId","episodeId") ON DELETE RESTRICT
);
CREATE INDEX "medical_credit_revisions_operationId_idx" ON public.medical_credit_revisions("operationId");
CREATE INDEX "medical_credit_revisions_attendanceId_studentId_idx" ON public.medical_credit_revisions("attendanceId","studentId");
CREATE INDEX medical_revision_decision_idx ON public.medical_credit_revisions("sourceDecisionId","attendanceId","studentId","episodeId");

DO $security$ DECLARE t TEXT; r TEXT; BEGIN
 FOREACH t IN ARRAY ARRAY['absence_operations','absence_evidence','absence_requests','absence_decisions','medical_carry_credits','medical_credit_revisions'] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC,oak_runtime',t);
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON public.%I FROM %I',t,r); END IF;
  END LOOP;
  EXECUTE format('GRANT SELECT,INSERT ON public.%I TO oak_attendance_owner',t);
  EXECUTE format('CREATE POLICY attendance_owner ON public.%I FOR ALL TO oak_attendance_owner USING(true) WITH CHECK(true)',t);
  IF t IN('absence_evidence','absence_requests','medical_carry_credits') THEN
   EXECUTE format('GRANT UPDATE ON public.%I TO oak_attendance_owner',t);
  ELSE
   EXECUTE format('CREATE TRIGGER medical_history_immutable BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.oak_guard_attendance_history()',t);
  END IF;
 END LOOP;
END $security$;
CREATE FUNCTION public.oak_guard_absence_projection() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE previous public.absence_requests%ROWTYPE;
BEGIN
 IF TG_TABLE_NAME='absence_evidence' THEN
  IF TG_OP='UPDATE' AND ((to_jsonb(NEW)-ARRAY['state','cleanupPending','readyAt']) IS DISTINCT FROM
   (to_jsonb(OLD)-ARRAY['state','cleanupPending','readyAt']) OR (OLD.state<>'PENDING' AND (NEW.state<>OLD.state OR NEW."readyAt" IS DISTINCT FROM OLD."readyAt"))) THEN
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
  IF TG_OP='INSERT' AND (NEW.version<>1 OR NEW.state<>'AVAILABLE') THEN
   RAISE EXCEPTION 'Initial available credit required' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND ((to_jsonb(NEW)-ARRAY['episodeId','sourceDecisionId','state','version','updatedAt']) IS DISTINCT FROM
   (to_jsonb(OLD)-ARRAY['episodeId','sourceDecisionId','state','version','updatedAt']) OR NEW.version<>OLD.version+1) THEN
   RAISE EXCEPTION 'Immutable medical credit source' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.absence_decisions d WHERE d.id=NEW."sourceDecisionId" AND d.decision='APPROVE_MEDICAL') THEN
   RAISE EXCEPTION 'Medical approval required' USING ERRCODE='23514';
  END IF;
  IF NEW.state='AVAILABLE' AND NOT EXISTS(SELECT 1 FROM public.attendance_records a
   JOIN public.absence_decisions d ON d.id=NEW."sourceDecisionId"
   JOIN public.absence_requests r ON r.id=d."requestId"
   WHERE a.id=NEW."attendanceId" AND a.mark='ABSENT' AND a.debit=1 AND a."absenceEpisodeId"=NEW."episodeId" AND r.state='APPROVED' AND r."supersededAt" IS NULL) THEN
   RAISE EXCEPTION 'Current consumed medical absence required' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_guard_absence_projection() FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_guard_absence_projection() FROM %I',r); END IF;
 END LOOP;
END $acl$;
CREATE TRIGGER absence_evidence_guard BEFORE INSERT OR UPDATE ON public.absence_evidence FOR EACH ROW EXECUTE FUNCTION public.oak_guard_absence_projection();
CREATE TRIGGER absence_request_guard BEFORE INSERT OR UPDATE ON public.absence_requests FOR EACH ROW EXECUTE FUNCTION public.oak_guard_absence_projection();
CREATE TRIGGER medical_credit_guard BEFORE INSERT OR UPDATE ON public.medical_carry_credits FOR EACH ROW EXECUTE FUNCTION public.oak_guard_absence_projection();
COMMIT;
