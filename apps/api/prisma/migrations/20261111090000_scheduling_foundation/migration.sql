-- Feature005 T003 foundation only: no resource/session seed or mutation entry point.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
CREATE TYPE public."TrainingSessionState" AS ENUM('DRAFT','PUBLISHED','CANCELLED');
CREATE TYPE public."SessionAssignmentState" AS ENUM('ACTIVE','RELEASED');
CREATE TYPE public."SchedulingAgeBandCode" AS ENUM('AGE_3_5','AGE_6_10','AGE_11_15','AGE_16_PLUS');
CREATE TYPE public."ScheduleEventKind" AS ENUM('ASSIGNED','CHANGED','CANCELLED');
CREATE TYPE public."ScheduleMutationKind" AS ENUM('CONFIG','CREATE','UPDATE','PUBLISH','CANCEL');
ALTER TABLE public.package_entitlements ADD CONSTRAINT "package_entitlements_id_userId_key" UNIQUE(id,"userId");
CREATE TABLE public.scheduling_age_bands(
 id UUID PRIMARY KEY,code public."SchedulingAgeBandCode" NOT NULL,"minAge" INTEGER NOT NULL,"maxAge" INTEGER,
 "policyVersion" INTEGER NOT NULL DEFAULT 1 CHECK("policyVersion">0),UNIQUE(code,"policyVersion"),UNIQUE(id,"policyVersion"),
 CONSTRAINT scheduling_fixed_bands CHECK (
  (code='AGE_3_5' AND "minAge"=3 AND "maxAge" IS NOT NULL AND "maxAge"=5) OR
  (code='AGE_6_10' AND "minAge"=6 AND "maxAge" IS NOT NULL AND "maxAge"=10) OR
  (code='AGE_11_15' AND "minAge"=11 AND "maxAge" IS NOT NULL AND "maxAge"=15) OR
  (code='AGE_16_PLUS' AND "minAge"=16 AND "maxAge" IS NULL))
);
CREATE TABLE public.scheduling_coaches(
 id UUID PRIMARY KEY,"displayName" VARCHAR(120) NOT NULL CHECK(char_length("displayName") BETWEEN 1 AND 120 AND "displayName"=btrim("displayName")),
 active BOOLEAN NOT NULL DEFAULT true,version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),"createdById" UUID NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now()
);
CREATE TABLE public.training_areas(
 id UUID PRIMARY KEY,"displayName" VARCHAR(120) NOT NULL CHECK(char_length("displayName") BETWEEN 1 AND 120 AND "displayName"=btrim("displayName")),
 active BOOLEAN NOT NULL DEFAULT true,version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),"createdById" UUID NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now()
);
CREATE TABLE public.scheduling_availability(
 id UUID PRIMARY KEY,"coachId" UUID REFERENCES public.scheduling_coaches(id) ON DELETE RESTRICT,
 "areaId" UUID REFERENCES public.training_areas(id) ON DELETE RESTRICT,
 "startsAt" TIMESTAMPTZ(3) NOT NULL,"endsAt" TIMESTAMPTZ(3) NOT NULL CHECK(isfinite("startsAt") AND isfinite("endsAt") AND "endsAt">"startsAt"),
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),"createdById" UUID NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 CONSTRAINT scheduling_one_resource CHECK (("coachId" IS NOT NULL)<>("areaId" IS NOT NULL))
);
CREATE INDEX "scheduling_availability_coachId_startsAt_endsAt_idx" ON public.scheduling_availability("coachId","startsAt","endsAt");
CREATE INDEX "scheduling_availability_areaId_startsAt_endsAt_idx" ON public.scheduling_availability("areaId","startsAt","endsAt");
CREATE TABLE public.group_training_sessions(
 id UUID PRIMARY KEY,"ageBandId" UUID NOT NULL,"ageBandVersion" INTEGER NOT NULL,
 "coachId" UUID NOT NULL REFERENCES public.scheduling_coaches(id) ON DELETE RESTRICT,
 "areaId" UUID NOT NULL REFERENCES public.training_areas(id) ON DELETE RESTRICT,
 "studentType" public."RegistrationStudentType" NOT NULL,program VARCHAR(8),
 "startsAt" TIMESTAMPTZ(3) NOT NULL,"endsAt" TIMESTAMPTZ(3) NOT NULL CHECK(isfinite("startsAt") AND isfinite("endsAt") AND "endsAt"="startsAt"+INTERVAL '90 minutes'),
 capacity INTEGER NOT NULL DEFAULT 10 CHECK(capacity BETWEEN 3 AND 10),state public."TrainingSessionState" NOT NULL DEFAULT 'DRAFT',
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),"displaySnapshot" JSONB NOT NULL,
 "publishedAt" TIMESTAMPTZ(3),"cancelledAt" TIMESTAMPTZ(3),"cancellationReason" VARCHAR(300),
 "createdById" UUID NOT NULL,"updatedById" UUID NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 FOREIGN KEY("ageBandId","ageBandVersion") REFERENCES public.scheduling_age_bands(id,"policyVersion") ON DELETE RESTRICT,
 CONSTRAINT scheduling_program CHECK (("studentType"='NEW_WHITE_BELT' AND program IS NULL) OR
  ("studentType"='EXPERIENCED' AND program IS NOT NULL AND program IN('kyorugi','poomsae','mixed'))),
 CONSTRAINT scheduling_display CHECK(coalesce(jsonb_typeof("displaySnapshot")='object' AND
  "displaySnapshot"-ARRAY['coachName','areaName']='{}'::jsonb AND
  jsonb_typeof("displaySnapshot"->'coachName')='string' AND jsonb_typeof("displaySnapshot"->'areaName')='string' AND
  char_length("displaySnapshot"->>'coachName') BETWEEN 1 AND 120 AND char_length("displaySnapshot"->>'areaName') BETWEEN 1 AND 120,false)),
 CONSTRAINT scheduling_session_state CHECK (
  (state='DRAFT' AND "publishedAt" IS NULL AND "cancelledAt" IS NULL AND "cancellationReason" IS NULL) OR
  (state='PUBLISHED' AND "publishedAt" IS NOT NULL AND "cancelledAt" IS NULL AND "cancellationReason" IS NULL) OR
  (state='CANCELLED' AND "cancelledAt" IS NOT NULL AND "cancellationReason" IS NOT NULL AND
   char_length("cancellationReason") BETWEEN 1 AND 300 AND "cancellationReason"=btrim("cancellationReason")))
);
CREATE INDEX "group_training_sessions_state_startsAt_id_idx" ON public.group_training_sessions(state,"startsAt",id);
CREATE INDEX "group_training_sessions_coachId_startsAt_idx" ON public.group_training_sessions("coachId","startsAt");
CREATE INDEX "group_training_sessions_areaId_startsAt_idx" ON public.group_training_sessions("areaId","startsAt");
CREATE TABLE public.session_assignments(
 id UUID PRIMARY KEY,"sessionId" UUID NOT NULL REFERENCES public.group_training_sessions(id) ON DELETE RESTRICT,
 "studentId" UUID NOT NULL,"entitlementId" UUID NOT NULL,state public."SessionAssignmentState" NOT NULL DEFAULT 'ACTIVE',
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),"eligibilitySnapshot" JSONB NOT NULL CHECK(jsonb_typeof("eligibilitySnapshot")='object' AND octet_length("eligibilitySnapshot"::text)<=16384),
 "publishedAt" TIMESTAMPTZ(3),"releasedAt" TIMESTAMPTZ(3),"releaseReason" VARCHAR(300),"createdById" UUID NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
 FOREIGN KEY("entitlementId","studentId") REFERENCES public.package_entitlements(id,"userId") ON DELETE RESTRICT,
 UNIQUE("sessionId","studentId"),UNIQUE(id,"studentId","sessionId"),
 CONSTRAINT scheduling_assignment_state CHECK ((state='ACTIVE' AND "releasedAt" IS NULL AND "releaseReason" IS NULL) OR
  (state='RELEASED' AND "releasedAt" IS NOT NULL AND "releaseReason" IS NOT NULL AND
   char_length("releaseReason") BETWEEN 1 AND 300 AND "releaseReason"=btrim("releaseReason")))
);
CREATE INDEX "session_assignments_studentId_state_sessionId_idx" ON public.session_assignments("studentId",state,"sessionId");
CREATE INDEX "session_assignments_entitlementId_state_idx" ON public.session_assignments("entitlementId",state);
CREATE TABLE public.scheduling_operations(
 "operationId" UUID PRIMARY KEY,"actorId" UUID NOT NULL,kind public."ScheduleMutationKind" NOT NULL,"targetId" UUID NOT NULL,
 "requestHash" CHAR(64) NOT NULL CHECK("requestHash"~'^[0-9a-f]{64}$'),
 "resultSnapshot" JSONB NOT NULL CHECK(jsonb_typeof("resultSnapshot")='object' AND octet_length("resultSnapshot"::text)<=65536),
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now()
);
CREATE INDEX "scheduling_operations_actorId_createdAt_idx" ON public.scheduling_operations("actorId","createdAt");
CREATE TABLE public.schedule_revisions(
 id UUID PRIMARY KEY,"sessionId" UUID NOT NULL REFERENCES public.group_training_sessions(id) ON DELETE RESTRICT,
 version INTEGER NOT NULL CHECK(version>0),"actorId" UUID NOT NULL,
 "operationId" UUID NOT NULL UNIQUE REFERENCES public.scheduling_operations("operationId") ON DELETE RESTRICT,
 "beforeSnapshot" JSONB CHECK("beforeSnapshot" IS NULL OR (jsonb_typeof("beforeSnapshot")='object' AND octet_length("beforeSnapshot"::text)<=65536)),
 "afterSnapshot" JSONB NOT NULL CHECK(jsonb_typeof("afterSnapshot")='object' AND octet_length("afterSnapshot"::text)<=65536),
 reason VARCHAR(300) CHECK(reason IS NULL OR (char_length(reason) BETWEEN 1 AND 300 AND reason=btrim(reason))),
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),UNIQUE("sessionId",version),UNIQUE(id,"sessionId")
);
CREATE TABLE public.schedule_recipient_events(
 id UUID PRIMARY KEY,"recipientId" UUID NOT NULL,"sessionId" UUID NOT NULL,"assignmentId" UUID NOT NULL,"revisionId" UUID NOT NULL,
 kind public."ScheduleEventKind" NOT NULL,
 "beforeSnapshot" JSONB CHECK("beforeSnapshot" IS NULL OR (jsonb_typeof("beforeSnapshot")='object' AND octet_length("beforeSnapshot"::text)<=8192)),
 "afterSnapshot" JSONB NOT NULL CHECK(jsonb_typeof("afterSnapshot")='object' AND octet_length("afterSnapshot"::text)<=8192),
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),UNIQUE("recipientId","revisionId",kind),
 FOREIGN KEY("assignmentId","recipientId","sessionId") REFERENCES public.session_assignments(id,"studentId","sessionId") ON DELETE RESTRICT,
 FOREIGN KEY("revisionId","sessionId") REFERENCES public.schedule_revisions(id,"sessionId") ON DELETE RESTRICT
);
CREATE INDEX "schedule_recipient_events_recipientId_createdAt_id_idx" ON public.schedule_recipient_events("recipientId","createdAt",id);
-- Recipient snapshots cannot become a second route to class roster/private data.
ALTER TABLE public.schedule_recipient_events ADD CONSTRAINT scheduling_event_public_keys CHECK (
 "afterSnapshot"-ARRAY['id','assignmentId','version','revisionId','trainingKind','program','coachName','areaName','startsAt','endsAt','timezone','status','cancellationReason']='{}'::jsonb AND
 ("beforeSnapshot" IS NULL OR "beforeSnapshot"-ARRAY['id','assignmentId','version','revisionId','trainingKind','program','coachName','areaName','startsAt','endsAt','timezone','status','cancellationReason']='{}'::jsonb));

-- Structural guards are not publication/capacity business workflows. T007-T009 add
-- authorized, locked mutations; this foundation grants no runtime write entry point.
CREATE FUNCTION public.oak_guard_scheduling_records() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF TG_OP='UPDATE' THEN
  IF TG_TABLE_NAME IN('scheduling_age_bands','schedule_revisions','scheduling_operations','schedule_recipient_events') THEN
   RAISE EXCEPTION 'Immutable scheduling evidence' USING ERRCODE='23514';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW."createdById" IS DISTINCT FROM OLD."createdById" OR
   NEW."createdAt" IS DISTINCT FROM OLD."createdAt" OR NEW.version<>OLD.version+1 THEN
   RAISE EXCEPTION 'Invalid scheduling revision' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='group_training_sessions' THEN
   IF OLD.state='CANCELLED' OR (OLD.state='PUBLISHED' AND NEW.state='DRAFT') OR
    (OLD."publishedAt" IS NOT NULL AND NEW."publishedAt" IS DISTINCT FROM OLD."publishedAt") THEN
    RAISE EXCEPTION 'Immutable published scheduling history' USING ERRCODE='23514';
   END IF;
  ELSIF TG_TABLE_NAME='session_assignments' THEN
   IF ROW(NEW."sessionId",NEW."studentId",NEW."entitlementId") IS DISTINCT FROM ROW(OLD."sessionId",OLD."studentId",OLD."entitlementId") OR
    (OLD."publishedAt" IS NOT NULL AND NEW."publishedAt" IS DISTINCT FROM OLD."publishedAt") THEN
    RAISE EXCEPTION 'Immutable assignment identity' USING ERRCODE='23514';
   END IF;
  END IF;
 END IF;
 IF TG_TABLE_NAME='session_assignments' THEN
 IF NEW."publishedAt" IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM public.group_training_sessions s WHERE s.id=NEW."sessionId" AND s.state<>'DRAFT' AND s."publishedAt" IS NOT NULL) THEN
  RAISE EXCEPTION 'Published session required' USING ERRCODE='23514';
 END IF;
 ELSIF TG_TABLE_NAME='schedule_revisions' THEN
 IF NOT EXISTS(
  SELECT 1 FROM public.scheduling_operations o WHERE o."operationId"=NEW."operationId" AND o."actorId"=NEW."actorId" AND o."targetId"=NEW."sessionId") THEN
  RAISE EXCEPTION 'Matching scheduling operation required' USING ERRCODE='23514';
 END IF;
 ELSIF TG_TABLE_NAME='schedule_recipient_events' THEN
 IF NOT EXISTS(
  SELECT 1 FROM public.session_assignments a JOIN public.group_training_sessions s ON s.id=a."sessionId"
  WHERE a.id=NEW."assignmentId" AND a."studentId"=NEW."recipientId" AND s.id=NEW."sessionId" AND a."publishedAt" IS NOT NULL AND s."publishedAt" IS NOT NULL AND s.state<>'DRAFT') THEN
  RAISE EXCEPTION 'Own published assignment required' USING ERRCODE='23514';
 END IF;
 END IF;
 RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_guard_scheduling_records() FROM PUBLIC,oak_runtime;
DO $triggers$ DECLARE t TEXT; BEGIN
 FOREACH t IN ARRAY ARRAY['scheduling_age_bands','scheduling_coaches','training_areas','scheduling_availability','group_training_sessions',
  'session_assignments','schedule_revisions','scheduling_operations','schedule_recipient_events'] LOOP
  EXECUTE format('CREATE TRIGGER scheduling_record_guard BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.oak_guard_scheduling_records()',t);
 END LOOP;
END $triggers$;

DO $owner$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_scheduling_owner') THEN
  CREATE ROLE oak_scheduling_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
 END IF;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='oak_scheduling_owner' AND
  (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) OR
  EXISTS(SELECT 1 FROM pg_auth_members WHERE member='oak_scheduling_owner'::regrole) OR
  pg_has_role('oak_runtime','oak_scheduling_owner','MEMBER') THEN RAISE EXCEPTION 'Unsafe scheduling owner'; END IF;
END $owner$;
GRANT USAGE ON SCHEMA public TO oak_scheduling_owner;
GRANT EXECUTE ON FUNCTION public.oak_current_user_id() TO oak_scheduling_owner;
GRANT SELECT(id,role) ON public.users TO oak_scheduling_owner;
CREATE POLICY scheduling_owner_user_read ON public.users FOR SELECT TO oak_scheduling_owner USING(true);
DO $security$ DECLARE t TEXT; api_role TEXT; BEGIN
 FOREACH t IN ARRAY ARRAY['scheduling_age_bands','scheduling_coaches','training_areas','scheduling_availability','group_training_sessions',
  'session_assignments','schedule_revisions','scheduling_operations','schedule_recipient_events'] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC,oak_runtime',t);
  FOREACH api_role IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=api_role) THEN EXECUTE format('REVOKE ALL ON public.%I FROM %I',t,api_role); END IF;
  END LOOP;
  EXECUTE format('GRANT SELECT,INSERT ON public.%I TO oak_scheduling_owner',t);
  IF t NOT IN('scheduling_age_bands','schedule_revisions','scheduling_operations','schedule_recipient_events') THEN
   EXECUTE format('GRANT UPDATE ON public.%I TO oak_scheduling_owner',t);
  END IF;
  EXECUTE format('CREATE POLICY scheduling_owner ON public.%I FOR ALL TO oak_scheduling_owner USING(true) WITH CHECK(true)',t);
  EXECUTE format('GRANT SELECT ON public.%I TO oak_runtime',t);
  EXECUTE format('CREATE POLICY scheduling_admin_read ON public.%I FOR SELECT TO oak_runtime USING(public.oak_registration_is_admin())',t);
 END LOOP;
END $security$;

-- Nonrecursive own-row predicate: the non-table-owner definer reads through its
-- explicit owner policies, never a broad Student policy on the resource directory.
CREATE FUNCTION public.oak_schedule_session_visible(p_session UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT EXISTS(SELECT 1 FROM public.users u JOIN public.session_assignments a ON a."studentId"=u.id
  JOIN public.group_training_sessions s ON s.id=a."sessionId"
  WHERE u.id=public.oak_current_user_id() AND u.role='STUDENT' AND s.id=p_session
   AND a."publishedAt" IS NOT NULL AND s."publishedAt" IS NOT NULL AND s.state<>'DRAFT')
$fn$;
REVOKE ALL ON FUNCTION public.oak_schedule_session_visible(UUID) FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_schedule_session_visible(UUID) FROM %I',r);
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_guard_scheduling_records() FROM %I',r);
  END IF;
 END LOOP;
END $acl$;
-- Grant before transfer: managed postgres can SET ROLE but need not inherit the
-- new owner's privileges. Source: prior enrollment SQLSTATE42501 deployment failure.
GRANT EXECUTE ON FUNCTION public.oak_schedule_session_visible(UUID) TO oak_runtime;
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
ALTER FUNCTION public.oak_schedule_session_visible(UUID) OWNER TO oak_scheduling_owner;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
CREATE POLICY scheduling_student_session ON public.group_training_sessions FOR SELECT TO oak_runtime
 USING(public.oak_schedule_session_visible(id));
CREATE POLICY scheduling_student_assignment ON public.session_assignments FOR SELECT TO oak_runtime
 USING("studentId"=public.oak_current_user_id() AND "publishedAt" IS NOT NULL AND public.oak_schedule_session_visible("sessionId"));
CREATE POLICY scheduling_student_event ON public.schedule_recipient_events FOR SELECT TO oak_runtime
 USING("recipientId"=public.oak_current_user_id() AND public.oak_schedule_session_visible("sessionId"));
COMMIT;
