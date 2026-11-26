-- Feature006 T004: closed accounting foundation. No runtime mutation/read API.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
ALTER TABLE public.session_assignments ADD CONSTRAINT session_assignments_attendance_source_key
 UNIQUE(id,"studentId","sessionId","entitlementId");
CREATE TABLE public.attendance_records (
 id UUID PRIMARY KEY,"assignmentId" UUID NOT NULL UNIQUE,"studentId" UUID NOT NULL,
 "sessionId" UUID NOT NULL,"entitlementId" UUID NOT NULL,
 mark VARCHAR(8) NOT NULL CHECK(mark IN('UNMARKED','PRESENT','ABSENT')),
 debit INTEGER NOT NULL CHECK(debit=CASE WHEN mark='UNMARKED' THEN 0 ELSE 1 END),
 version INTEGER NOT NULL CHECK(version>0),"absenceEpisodeId" UUID,
 "updatedById" UUID NOT NULL,"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT attendance_episode CHECK((mark='ABSENT')=("absenceEpisodeId" IS NOT NULL)),
 CONSTRAINT attendance_record_source FOREIGN KEY("assignmentId","studentId","sessionId","entitlementId")
  REFERENCES public.session_assignments(id,"studentId","sessionId","entitlementId") ON DELETE RESTRICT,
 CONSTRAINT attendance_record_assignment_source_key UNIQUE("assignmentId","studentId","sessionId","entitlementId"),
 CONSTRAINT attendance_record_identity_key UNIQUE(id,"entitlementId","studentId")
);
CREATE INDEX "attendance_records_studentId_sessionId_idx" ON public.attendance_records("studentId","sessionId");
CREATE INDEX "attendance_records_sessionId_idx" ON public.attendance_records("sessionId");
CREATE INDEX "attendance_records_entitlementId_idx" ON public.attendance_records("entitlementId");
CREATE TABLE public.attendance_operations (
 "operationId" UUID PRIMARY KEY,"actorId" UUID NOT NULL,"sessionId" UUID NOT NULL,
 "requestHash" VARCHAR(64) NOT NULL CHECK("requestHash" ~ '^[0-9a-f]{64}$'),
 receipt JSONB NOT NULL CHECK(jsonb_typeof(receipt)='object' AND octet_length(receipt::text)<=32768),
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT attendance_operation_actor_key UNIQUE("operationId","actorId")
);
CREATE INDEX "attendance_operations_actorId_createdAt_idx" ON public.attendance_operations("actorId","createdAt");
CREATE INDEX "attendance_operations_sessionId_idx" ON public.attendance_operations("sessionId");
CREATE TABLE public.attendance_revisions (
 id UUID PRIMARY KEY,"attendanceId" UUID NOT NULL,"entitlementId" UUID NOT NULL,"studentId" UUID NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),"oldMark" VARCHAR(8) NOT NULL,"newMark" VARCHAR(8) NOT NULL,
 "oldDebit" INTEGER NOT NULL,"newDebit" INTEGER NOT NULL,"actorId" UUID NOT NULL,
 "operationId" UUID NOT NULL,
 "correctionReason" VARCHAR(300),"createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT attendance_revision_marks CHECK("oldMark" IN('UNMARKED','PRESENT','ABSENT') AND "newMark" IN('UNMARKED','PRESENT','ABSENT') AND "oldMark"<>"newMark"),
 CONSTRAINT attendance_revision_debits CHECK("oldDebit"=CASE WHEN "oldMark"='UNMARKED' THEN 0 ELSE 1 END AND "newDebit"=CASE WHEN "newMark"='UNMARKED' THEN 0 ELSE 1 END),
 CONSTRAINT attendance_revision_reason CHECK(("correctionReason" IS NULL OR (char_length("correctionReason") BETWEEN 1 AND 300 AND "correctionReason"=btrim("correctionReason"))) AND (version=1 OR "correctionReason" IS NOT NULL)),
 CONSTRAINT attendance_revision_source FOREIGN KEY("attendanceId","entitlementId","studentId") REFERENCES public.attendance_records(id,"entitlementId","studentId") ON DELETE RESTRICT,
 CONSTRAINT attendance_revision_operation_actor FOREIGN KEY("operationId","actorId") REFERENCES public.attendance_operations("operationId","actorId") ON DELETE RESTRICT,
 UNIQUE("attendanceId",version),
 CONSTRAINT attendance_revision_entry_source_key UNIQUE(id,"attendanceId","entitlementId","studentId","newDebit")
);
CREATE INDEX "attendance_revisions_operationId_idx" ON public.attendance_revisions("operationId");
CREATE INDEX "attendance_revisions_entitlementId_studentId_idx" ON public.attendance_revisions("entitlementId","studentId");
CREATE TABLE public.package_session_entries (
 id UUID PRIMARY KEY,"revisionId" UUID NOT NULL UNIQUE,"attendanceId" UUID NOT NULL,
 "entitlementId" UUID NOT NULL,"studentId" UUID NOT NULL,delta INTEGER NOT NULL CHECK(delta BETWEEN -1 AND 1),
 "resultingDebit" INTEGER NOT NULL CHECK("resultingDebit" IN(0,1)),"createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT attendance_entry_revision_source FOREIGN KEY("revisionId","attendanceId","entitlementId","studentId","resultingDebit")
 REFERENCES public.attendance_revisions(id,"attendanceId","entitlementId","studentId","newDebit") ON DELETE RESTRICT,
 CONSTRAINT attendance_entry_revision_identity_key UNIQUE("revisionId","attendanceId","entitlementId","studentId","resultingDebit")
);
CREATE INDEX "package_session_entries_entitlementId_studentId_idx" ON public.package_session_entries("entitlementId","studentId");
CREATE INDEX "package_session_entries_attendanceId_idx" ON public.package_session_entries("attendanceId");

DO $owner$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_attendance_owner') THEN
  CREATE ROLE oak_attendance_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
 END IF;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_attendance_owner' AND
  (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) OR
  EXISTS(SELECT 1 FROM pg_auth_members WHERE member='oak_attendance_owner'::regrole) OR
  pg_has_role('oak_runtime','oak_attendance_owner','MEMBER') THEN RAISE EXCEPTION 'Unsafe attendance owner'; END IF;
END $owner$;
GRANT USAGE ON SCHEMA public TO oak_attendance_owner;
DO $security$ DECLARE t TEXT; r TEXT; BEGIN
 FOREACH t IN ARRAY ARRAY['attendance_records','attendance_operations','attendance_revisions','package_session_entries'] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC,oak_runtime',t);
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON public.%I FROM %I',t,r); END IF;
  END LOOP;
  EXECUTE format('GRANT SELECT,INSERT ON public.%I TO oak_attendance_owner',t);
  EXECUTE format('CREATE POLICY attendance_owner ON public.%I FOR ALL TO oak_attendance_owner USING(true) WITH CHECK(true)',t);
 END LOOP;
END $security$;
GRANT UPDATE ON public.attendance_records TO oak_attendance_owner;
GRANT SELECT ON public.package_entitlements TO oak_attendance_owner;
GRANT UPDATE("usedSessions") ON public.package_entitlements TO oak_attendance_owner;
CREATE POLICY attendance_package_read ON public.package_entitlements FOR SELECT TO oak_attendance_owner USING(true);
CREATE POLICY attendance_package_update ON public.package_entitlements FOR UPDATE TO oak_attendance_owner USING(true) WITH CHECK(true);

CREATE FUNCTION public.oak_guard_attendance_history() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN RAISE EXCEPTION 'Immutable attendance history' USING ERRCODE='23514'; END $fn$;
CREATE FUNCTION public.oak_guard_attendance_usage() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW."usedSessions"<>0 THEN RAISE EXCEPTION 'Initial usage must be zero' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF current_user<>'oak_attendance_owner' OR
  (to_jsonb(NEW)-'usedSessions') IS DISTINCT FROM (to_jsonb(OLD)-'usedSessions') THEN
  RAISE EXCEPTION 'Immutable paid snapshot' USING ERRCODE='23514';
 END IF;
 IF NEW."usedSessions" IS DISTINCT FROM (SELECT coalesce(sum(delta),0) FROM public.package_session_entries WHERE "entitlementId"=NEW.id AND "studentId"=NEW."userId") THEN
  RAISE EXCEPTION 'Attendance journal mismatch' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;
CREATE FUNCTION public.oak_guard_attendance_entry() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE r public.attendance_revisions%ROWTYPE;
BEGIN
 SELECT * INTO r FROM public.attendance_revisions WHERE id=NEW."revisionId";
 IF r.id IS NULL OR NEW.delta<>r."newDebit"-r."oldDebit" THEN
  RAISE EXCEPTION 'Invalid attendance delta' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_guard_attendance_history(),public.oak_guard_attendance_usage(),public.oak_guard_attendance_entry() FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_guard_attendance_history(),public.oak_guard_attendance_usage(),public.oak_guard_attendance_entry() FROM %I',r);
  END IF;
 END LOOP;
END $acl$;
CREATE TRIGGER attendance_entry_delta BEFORE INSERT ON public.package_session_entries FOR EACH ROW EXECUTE FUNCTION public.oak_guard_attendance_entry();
-- Neither application role receives DELETE. Privileged, explicitly owned fixture
-- cleanup remains possible; there is no application history-delete entry point.
CREATE TRIGGER attendance_revision_immutable BEFORE UPDATE ON public.attendance_revisions FOR EACH ROW EXECUTE FUNCTION public.oak_guard_attendance_history();
CREATE TRIGGER attendance_operation_immutable BEFORE UPDATE ON public.attendance_operations FOR EACH ROW EXECUTE FUNCTION public.oak_guard_attendance_history();
CREATE TRIGGER attendance_entry_immutable BEFORE UPDATE ON public.package_session_entries FOR EACH ROW EXECUTE FUNCTION public.oak_guard_attendance_history();
-- Keep the existing payment-confirmed INSERT validation; replace only the package
-- UPDATE guard with a narrower projection-only path. Other enrollment triggers remain.
DROP TRIGGER enrollment_record_guard ON public.package_entitlements;
CREATE TRIGGER enrollment_record_guard BEFORE INSERT ON public.package_entitlements FOR EACH ROW EXECUTE FUNCTION public.oak_guard_enrollment_records();
CREATE TRIGGER attendance_usage_guard BEFORE INSERT OR UPDATE ON public.package_entitlements FOR EACH ROW EXECUTE FUNCTION public.oak_guard_attendance_usage();
ALTER TABLE public.package_entitlements DROP CONSTRAINT "package_entitlements_usedSessions_check";
ALTER TABLE public.package_entitlements ADD CONSTRAINT package_usage_bounds CHECK("usedSessions">=0 AND "usedSessions"<="totalSessions");
COMMIT;
