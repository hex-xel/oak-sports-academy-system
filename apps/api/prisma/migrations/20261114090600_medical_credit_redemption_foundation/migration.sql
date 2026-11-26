-- Feature007 T006: private single-use destination/accounting foundation only.
-- No spending RPC, public reader or automatic current-package refund is exposed.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

DO $owner$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_attendance_owner') OR
  EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_attendance_owner' AND (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) OR
  EXISTS(SELECT 1 FROM pg_auth_members WHERE member='oak_attendance_owner'::regrole) OR
  pg_has_role('oak_runtime','oak_attendance_owner','MEMBER') OR pg_has_role('oak_enrollment_owner','oak_attendance_owner','MEMBER') OR
  has_schema_privilege('oak_attendance_owner','public','CREATE') THEN
  RAISE EXCEPTION 'Unsafe medical redemption owner';
 END IF;
END $owner$;

ALTER TABLE public.medical_carry_credits DROP CONSTRAINT medical_carry_credits_state_check;
ALTER TABLE public.medical_carry_credits ADD CONSTRAINT medical_credit_state CHECK(state IN('AVAILABLE','VOID','REDEEMED'));
ALTER TABLE public.medical_credit_revisions ALTER COLUMN action TYPE VARCHAR(6);
ALTER TABLE public.medical_credit_revisions DROP CONSTRAINT medical_credit_revisions_action_check;
ALTER TABLE public.medical_credit_revisions ADD CONSTRAINT medical_revision_action CHECK(action IN('EARN','VOID','REDEEM')),
 ADD CONSTRAINT medical_revision_redemption_key UNIQUE(id,"creditId","attendanceId","studentId","entitlementId",version,action,"operationId","actorId","createdAt","episodeId","sourceDecisionId");
ALTER TABLE public.renewal_activations ADD CONSTRAINT renewal_activation_redemption_key
 UNIQUE(id,"enrollmentId","userId","successorId","cycleNumber","operationId","actorId","redemptionBatchId","confirmedAt");

CREATE TABLE public.medical_credit_redemptions (
 id UUID PRIMARY KEY,"creditId" UUID NOT NULL UNIQUE,"attendanceId" UUID NOT NULL UNIQUE,"studentId" UUID NOT NULL,
 "entitlementId" UUID NOT NULL,"enrollmentId" UUID NOT NULL,"sourceCycle" INTEGER NOT NULL CHECK("sourceCycle">=0),
 "episodeId" UUID NOT NULL,"sourceDecisionId" UUID NOT NULL,"creditVersion" INTEGER NOT NULL CHECK("creditVersion">1),
 "revisionId" UUID NOT NULL UNIQUE,action VARCHAR(6) NOT NULL DEFAULT 'REDEEM' CHECK(action='REDEEM'),
 "activationId" UUID NOT NULL,"destinationEntitlementId" UUID NOT NULL,"destinationCycle" INTEGER NOT NULL CHECK("destinationCycle">"sourceCycle"),
 "operationId" UUID NOT NULL,"actorId" UUID NOT NULL,"redemptionBatchId" UUID NOT NULL,"redeemedAt" TIMESTAMPTZ(3) NOT NULL,
 CONSTRAINT medical_redemption_credit_source FOREIGN KEY("creditId","attendanceId","studentId","entitlementId") REFERENCES public.medical_carry_credits(id,"attendanceId","studentId","entitlementId") ON DELETE RESTRICT,
 CONSTRAINT medical_redemption_package_source FOREIGN KEY("entitlementId","enrollmentId","studentId","sourceCycle") REFERENCES public.package_entitlements(id,"enrollmentId","userId","cycleNumber") ON DELETE RESTRICT,
 CONSTRAINT medical_redemption_revision_source FOREIGN KEY("revisionId","creditId","attendanceId","studentId","entitlementId","creditVersion",action,"operationId","actorId","redeemedAt","episodeId","sourceDecisionId")
  REFERENCES public.medical_credit_revisions(id,"creditId","attendanceId","studentId","entitlementId",version,action,"operationId","actorId","createdAt","episodeId","sourceDecisionId") ON DELETE RESTRICT,
 CONSTRAINT medical_redemption_activation_source FOREIGN KEY("activationId","enrollmentId","studentId","destinationEntitlementId","destinationCycle","operationId","actorId","redemptionBatchId","redeemedAt")
  REFERENCES public.renewal_activations(id,"enrollmentId","userId","successorId","cycleNumber","operationId","actorId","redemptionBatchId","confirmedAt") ON DELETE RESTRICT,
 CONSTRAINT medical_redemption_credit_owner_key UNIQUE("creditId","attendanceId","studentId","entitlementId")
);
CREATE INDEX medical_redemption_activation_idx ON public.medical_credit_redemptions("activationId");
CREATE INDEX medical_redemption_package_idx ON public.medical_credit_redemptions("entitlementId","enrollmentId","studentId","sourceCycle");
CREATE INDEX medical_redemption_student_history_idx ON public.medical_credit_redemptions("studentId","redeemedAt",id);
ALTER TABLE public.medical_credit_redemptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.medical_credit_redemptions FROM PUBLIC,oak_runtime,oak_enrollment_owner;
GRANT SELECT,INSERT ON public.medical_credit_redemptions TO oak_attendance_owner;
CREATE POLICY medical_redemption_private_owner ON public.medical_credit_redemptions FOR ALL TO oak_attendance_owner USING(true) WITH CHECK(true);
-- The attendance owner sees only generic financial source/count fields. Enrollment
-- owner receives no medical-table SELECT or writes; T018 will add a narrow helper.
GRANT SELECT(id,"enrollmentId","userId","successorId","cycleNumber","operationId","actorId","redemptionBatchId","confirmedAt","redeemedSessions") ON public.renewal_activations TO oak_attendance_owner;
CREATE POLICY medical_activation_count_read ON public.renewal_activations FOR SELECT TO oak_attendance_owner USING(true);

CREATE FUNCTION public.oak_guard_medical_redemption_revision() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE c public.medical_carry_credits%ROWTYPE;
BEGIN
 SELECT * INTO c FROM public.medical_carry_credits WHERE id=NEW."creditId";
 IF NEW.action='REDEEM' THEN
  IF c.id IS NULL OR c.state<>'REDEEMED' OR c.version<>NEW.version OR c."episodeId"<>NEW."episodeId" OR c."sourceDecisionId"<>NEW."sourceDecisionId" THEN
   RAISE EXCEPTION 'Invalid medical redemption revision' USING ERRCODE='23514'; END IF;
 ELSIF c.state='REDEEMED' OR EXISTS(SELECT 1 FROM public.medical_credit_redemptions WHERE "creditId"=NEW."creditId") THEN
  RAISE EXCEPTION 'Redeemed class cannot earn or void again' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;

-- Definer is the restricted attendance owner, not the deployment login: deferred
-- checks need the same private read scope after a future RPC returns to runtime.
CREATE FUNCTION public.oak_check_medical_redemption() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE d public.medical_credit_redemptions%ROWTYPE; c public.medical_carry_credits%ROWTYPE;
 expected INTEGER; destination UUID; actual BIGINT; package_count INTEGER; activation UUID;
BEGIN
 IF TG_TABLE_NAME='renewal_activations' THEN activation:=NEW.id;
 ELSE
  IF TG_TABLE_NAME='medical_carry_credits' THEN
   IF NEW.state<>'REDEEMED' THEN RETURN NULL; END IF;
   SELECT * INTO d FROM public.medical_credit_redemptions WHERE "creditId"=NEW.id;
  ELSIF TG_TABLE_NAME='medical_credit_revisions' THEN
   IF NEW.action<>'REDEEM' THEN RETURN NULL; END IF;
   SELECT * INTO d FROM public.medical_credit_redemptions WHERE "revisionId"=NEW.id;
  ELSE SELECT * INTO d FROM public.medical_credit_redemptions WHERE id=NEW.id;
  END IF;
  IF d.id IS NULL THEN RAISE EXCEPTION 'Redeemed credit missing durable destination' USING ERRCODE='23514'; END IF;
  SELECT * INTO c FROM public.medical_carry_credits WHERE id=d."creditId";
  IF c.state<>'REDEEMED' OR c.version<>d."creditVersion" OR c."updatedAt"<>d."redeemedAt" OR
   c."episodeId"<>d."episodeId" OR c."sourceDecisionId"<>d."sourceDecisionId" THEN
   RAISE EXCEPTION 'Medical redemption terminal source mismatch' USING ERRCODE='23514'; END IF;
  activation:=d."activationId";
 END IF;
 SELECT "redeemedSessions","successorId" INTO expected,destination FROM public.renewal_activations WHERE id=activation;
 SELECT count(*) INTO actual FROM public.medical_credit_redemptions WHERE "activationId"=activation;
 SELECT "redeemedSessions" INTO package_count FROM public.package_entitlements WHERE id=destination;
 IF expected IS NULL OR package_count IS DISTINCT FROM expected OR actual<>expected::bigint THEN
  RAISE EXCEPTION 'Renewal medical session count mismatch' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $fn$;

CREATE TRIGGER medical_redemption_revision_guard BEFORE INSERT ON public.medical_credit_revisions FOR EACH ROW EXECUTE FUNCTION public.oak_guard_medical_redemption_revision();
CREATE TRIGGER medical_redemption_immutable BEFORE UPDATE ON public.medical_credit_redemptions FOR EACH ROW EXECUTE FUNCTION public.oak_guard_attendance_history();
CREATE CONSTRAINT TRIGGER medical_redemption_source_required AFTER INSERT OR UPDATE ON public.medical_carry_credits DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_check_medical_redemption();
CREATE CONSTRAINT TRIGGER medical_redemption_revision_required AFTER INSERT ON public.medical_credit_revisions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_check_medical_redemption();
CREATE CONSTRAINT TRIGGER medical_redemption_destination_required AFTER INSERT ON public.medical_credit_redemptions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_check_medical_redemption();
CREATE CONSTRAINT TRIGGER medical_redemption_activation_count AFTER INSERT ON public.renewal_activations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_check_medical_redemption();
ALTER TABLE public.renewal_activations DROP CONSTRAINT renewal_credit_redemption_closed;

REVOKE ALL ON FUNCTION public.oak_guard_medical_redemption_revision(),public.oak_check_medical_redemption() FROM PUBLIC,oak_runtime,oak_enrollment_owner;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('REVOKE ALL ON public.medical_credit_redemptions FROM %I',r);
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_guard_medical_redemption_revision(),public.oak_check_medical_redemption() FROM %I',r);
  END IF;
 END LOOP;
END $acl$;
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
ALTER FUNCTION public.oak_check_medical_redemption() OWNER TO oak_attendance_owner;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;

-- The existing projection guard is replaced below without changing evidence or
-- submission rules, preserving all legacy unredeemed AVAILABLE/VOID behavior.

CREATE OR REPLACE FUNCTION public.oak_guard_absence_projection() RETURNS TRIGGER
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
