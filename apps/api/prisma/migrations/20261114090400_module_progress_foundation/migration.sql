-- Feature007 T004: closed assessed-progress foundation, no API/definer entry point.
-- No historical completion is inferred or backfilled from payments/attendance.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

DO $owner$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_enrollment_owner') OR
  EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_enrollment_owner' AND
   (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) OR
  EXISTS(SELECT 1 FROM pg_auth_members WHERE member='oak_enrollment_owner'::regrole) OR
  pg_has_role('oak_runtime','oak_enrollment_owner','MEMBER') OR
  has_schema_privilege('oak_enrollment_owner','public','CREATE') THEN
  RAISE EXCEPTION 'Unsafe module progress owner';
 END IF;
END $owner$;

CREATE TABLE public.module_progress (
 id UUID PRIMARY KEY,"enrollmentId" UUID NOT NULL,"userId" UUID NOT NULL,
 module INTEGER NOT NULL CHECK(module IN(1,2)),
 state VARCHAR(11) NOT NULL DEFAULT 'IN_PROGRESS' CHECK(state IN('IN_PROGRESS','COMPLETED')),
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),"completedAt" TIMESTAMPTZ(3),"latestRevisionId" UUID,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT module_progress_enrollment_source FOREIGN KEY("enrollmentId","userId") REFERENCES public.student_enrollments(id,"userId") ON DELETE RESTRICT,
 CONSTRAINT module_progress_enrollment_module_key UNIQUE("enrollmentId",module),
 CONSTRAINT module_progress_identity_key UNIQUE(id,"enrollmentId","userId",module),
 CONSTRAINT module_progress_state_time CHECK((state='COMPLETED' AND "completedAt" IS NOT NULL AND "completedAt"="updatedAt") OR (state='IN_PROGRESS' AND "completedAt" IS NULL)),
 CONSTRAINT module_progress_initial CHECK((version=1 AND state='IN_PROGRESS' AND "latestRevisionId" IS NULL) OR (version>1 AND "latestRevisionId" IS NOT NULL))
);
CREATE INDEX "module_progress_userId_module_idx" ON public.module_progress("userId",module);
CREATE INDEX "module_progress_latestRevisionId_idx" ON public.module_progress("latestRevisionId");

CREATE TABLE public.module_progress_operations (
 "operationId" UUID PRIMARY KEY,"actorId" UUID NOT NULL,"enrollmentId" UUID NOT NULL,"userId" UUID NOT NULL,
 module INTEGER NOT NULL CHECK(module IN(1,2)),action VARCHAR(8) NOT NULL CHECK(action IN('COMPLETE','REVERSE')),
 "expectedVersion" INTEGER NOT NULL CHECK("expectedVersion">0 AND "expectedVersion"<2147483647),
 "requestHash" VARCHAR(64) NOT NULL CHECK("requestHash" ~ '^[0-9a-f]{64}$'),
 receipt JSONB NOT NULL CHECK(jsonb_typeof(receipt)='object' AND octet_length(receipt::text)<=32768),
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT module_operation_enrollment_source FOREIGN KEY("enrollmentId","userId") REFERENCES public.student_enrollments(id,"userId") ON DELETE RESTRICT,
 CONSTRAINT module_operation_source_key UNIQUE("operationId","actorId","enrollmentId","userId",module,action,"expectedVersion")
);
CREATE INDEX "module_progress_operations_actorId_createdAt_idx" ON public.module_progress_operations("actorId","createdAt");
CREATE INDEX module_operations_enrollment_history_idx ON public.module_progress_operations("enrollmentId","userId",module,"createdAt");

CREATE TABLE public.module_progress_revisions (
 id UUID PRIMARY KEY,"progressId" UUID NOT NULL,"enrollmentId" UUID NOT NULL,"userId" UUID NOT NULL,
 module INTEGER NOT NULL CHECK(module IN(1,2)),version INTEGER NOT NULL CHECK(version>=2),
 "oldState" VARCHAR(11) NOT NULL,"newState" VARCHAR(11) NOT NULL,"sourcePaymentId" UUID NOT NULL,
 "actorId" UUID NOT NULL,"operationId" UUID NOT NULL UNIQUE,action VARCHAR(8) NOT NULL,
 "expectedVersion" INTEGER NOT NULL CHECK("expectedVersion">0 AND "expectedVersion"<2147483647 AND version="expectedVersion"+1),
 note VARCHAR(300) NOT NULL CHECK(char_length(note) BETWEEN 1 AND 300 AND note=btrim(note) AND note !~ '^[[:space:]]*$'),
 "dependencySnapshot" JSONB NOT NULL CHECK(jsonb_typeof("dependencySnapshot")='object' AND octet_length("dependencySnapshot"::text)<=4096),
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT module_revision_transition CHECK((action='COMPLETE' AND "oldState"='IN_PROGRESS' AND "newState"='COMPLETED') OR (action='REVERSE' AND "oldState"='COMPLETED' AND "newState"='IN_PROGRESS')),
 CONSTRAINT module_revision_progress_source FOREIGN KEY("progressId","enrollmentId","userId",module) REFERENCES public.module_progress(id,"enrollmentId","userId",module) ON DELETE RESTRICT,
 CONSTRAINT module_revision_paid_source FOREIGN KEY("sourcePaymentId","userId") REFERENCES public.enrollment_payments(id,"userId") ON DELETE RESTRICT,
 CONSTRAINT module_revision_operation_source FOREIGN KEY("operationId","actorId","enrollmentId","userId",module,action,"expectedVersion") REFERENCES public.module_progress_operations("operationId","actorId","enrollmentId","userId",module,action,"expectedVersion") ON DELETE RESTRICT,
 CONSTRAINT module_revision_version_key UNIQUE("progressId",version),
 CONSTRAINT module_revision_projection_key UNIQUE(id,"progressId","enrollmentId","userId",module,version,"newState","createdAt")
);
CREATE INDEX "module_progress_revisions_sourcePaymentId_userId_idx" ON public.module_progress_revisions("sourcePaymentId","userId");
CREATE INDEX module_revisions_enrollment_history_idx ON public.module_progress_revisions("enrollmentId","userId",module,"createdAt",id);
-- This deliberately deferred cycle lets a private writer update the projection
-- before inserting its revision; COMMIT cannot leave a fabricated projection.
ALTER TABLE public.module_progress ADD CONSTRAINT module_progress_latest_revision
 FOREIGN KEY("latestRevisionId",id,"enrollmentId","userId",module,version,state,"updatedAt")
 REFERENCES public.module_progress_revisions(id,"progressId","enrollmentId","userId",module,version,"newState","createdAt")
 ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;

DO $security$ DECLARE t TEXT; r TEXT; BEGIN
 FOREACH t IN ARRAY ARRAY['module_progress','module_progress_operations','module_progress_revisions'] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC,oak_runtime',t);
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON public.%I FROM %I',t,r); END IF;
  END LOOP;
  EXECUTE format('GRANT SELECT,INSERT ON public.%I TO oak_enrollment_owner',t);
  EXECUTE format('CREATE POLICY module_private_owner ON public.%I FOR ALL TO oak_enrollment_owner USING(true) WITH CHECK(true)',t);
 END LOOP;
END $security$;
GRANT UPDATE(state,version,"completedAt","latestRevisionId","updatedAt") ON public.module_progress TO oak_enrollment_owner;

CREATE FUNCTION public.oak_guard_module_history() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN RAISE EXCEPTION 'Immutable module history' USING ERRCODE='23514'; END $fn$;

CREATE FUNCTION public.oak_guard_module_progress() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW.version<>1 OR NEW.state<>'IN_PROGRESS' OR NEW."latestRevisionId" IS NOT NULL THEN
   RAISE EXCEPTION 'Invalid initial module progress' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.student_enrollments e JOIN public.registration_applications a ON a.id=e."applicationId" AND a."userId"=e."userId"
   WHERE e.id=NEW."enrollmentId" AND e."userId"=NEW."userId" AND a."studentType"='NEW_WHITE_BELT') THEN
   RAISE EXCEPTION 'Invalid module enrollment source' USING ERRCODE='23514';
  END IF;
 ELSE
  IF (to_jsonb(NEW)-ARRAY['state','version','completedAt','latestRevisionId','updatedAt']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['state','version','completedAt','latestRevisionId','updatedAt']) OR
    NEW.version::bigint<>OLD.version::bigint+1 OR NEW.state=OLD.state OR NEW."latestRevisionId" IS NOT DISTINCT FROM OLD."latestRevisionId" THEN
   RAISE EXCEPTION 'Invalid module projection transition' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END $fn$;

CREATE FUNCTION public.oak_guard_module_revision() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE p public.module_progress%ROWTYPE; prior_state TEXT;
BEGIN
 SELECT * INTO p FROM public.module_progress WHERE id=NEW."progressId";
 IF p.id IS NULL OR p.version<>NEW.version OR p."latestRevisionId" IS DISTINCT FROM NEW.id OR p.state<>NEW."newState" OR p."updatedAt"<>NEW."createdAt" THEN
  RAISE EXCEPTION 'Module revision projection mismatch' USING ERRCODE='23514';
 END IF;
 IF NEW.version=2 THEN prior_state:='IN_PROGRESS';
 ELSE SELECT "newState" INTO prior_state FROM public.module_progress_revisions WHERE "progressId"=NEW."progressId" AND version=NEW."expectedVersion"; END IF;
 IF prior_state IS DISTINCT FROM NEW."oldState" THEN RAISE EXCEPTION 'Module revision chain mismatch' USING ERRCODE='23514'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=NEW."actorId" AND role='ADMIN') THEN
  RAISE EXCEPTION 'Invalid module assessment actor' USING ERRCODE='23514';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.enrollment_payments pay JOIN public.enrollment_checkouts c ON c.id=pay."checkoutId" AND c."userId"=pay."userId"
  WHERE pay.id=NEW."sourcePaymentId" AND pay."userId"=NEW."userId" AND pay.status='CONFIRMED' AND c."studentType"='NEW_WHITE_BELT'
   AND ((NEW.module=1 AND c."offerCode"::text IN('MODULE_1_GROUP','MODULE_1_GROUP_RENEWAL')) OR (NEW.module=2 AND c."offerCode"::text='MODULE_2_GROUP_RENEWAL'))) THEN
  RAISE EXCEPTION 'Invalid assessed paid module source' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;

CREATE FUNCTION public.oak_check_module_sequence() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF EXISTS(SELECT 1 FROM public.module_progress p2 WHERE p2."enrollmentId"=NEW."enrollmentId" AND p2.module=2 AND p2.state='COMPLETED'
  AND NOT EXISTS(SELECT 1 FROM public.module_progress p1 WHERE p1."enrollmentId"=p2."enrollmentId" AND p1."userId"=p2."userId" AND p1.module=1 AND p1.state='COMPLETED')) THEN
  RAISE EXCEPTION 'Invalid assessed module sequence' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $fn$;

CREATE FUNCTION public.oak_check_module_operation() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.module_progress_revisions WHERE "operationId"=NEW."operationId") THEN
  RAISE EXCEPTION 'Module operation missing revision' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $fn$;

CREATE TRIGGER module_progress_guard BEFORE INSERT OR UPDATE ON public.module_progress FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_progress();
CREATE TRIGGER module_revision_guard BEFORE INSERT ON public.module_progress_revisions FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_revision();
CREATE TRIGGER module_revision_immutable BEFORE UPDATE ON public.module_progress_revisions FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_history();
CREATE TRIGGER module_operation_immutable BEFORE UPDATE ON public.module_progress_operations FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_history();
CREATE CONSTRAINT TRIGGER module_sequence_guard AFTER INSERT OR UPDATE ON public.module_progress DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_check_module_sequence();
CREATE CONSTRAINT TRIGGER module_operation_receipt_guard AFTER INSERT ON public.module_progress_operations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.oak_check_module_operation();

REVOKE ALL ON FUNCTION public.oak_guard_module_history(),public.oak_guard_module_progress(),public.oak_guard_module_revision(),public.oak_check_module_sequence(),public.oak_check_module_operation() FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_guard_module_history(),public.oak_guard_module_progress(),public.oak_guard_module_revision(),public.oak_check_module_sequence(),public.oak_check_module_operation() FROM %I',r);
  END IF;
 END LOOP;
END $acl$;
COMMIT;
