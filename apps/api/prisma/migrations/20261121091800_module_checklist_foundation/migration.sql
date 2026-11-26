-- T025 private foundation only. No runtime reads/writes or progression changes yet.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.module_checklist_attempts (
 id uuid PRIMARY KEY,
 "studentId" uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 "actorId" uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 module smallint NOT NULL CHECK(module BETWEEN 1 AND 3),
 attempt integer NOT NULL CHECK(attempt>0),
 "operationId" uuid NOT NULL UNIQUE,
 "requestHash" text NOT NULL CHECK("requestHash" ~ '^[0-9a-f]{64}$'),
 "checklistVersion" text NOT NULL CHECK(char_length("checklistVersion") BETWEEN 1 AND 80),
 "checklistSnapshot" jsonb NOT NULL CHECK(jsonb_typeof("checklistSnapshot")='array' AND jsonb_array_length("checklistSnapshot") BETWEEN 1 AND 30),
 "demonstratedCriterionIds" jsonb NOT NULL CHECK(jsonb_typeof("demonstratedCriterionIds")='array' AND jsonb_array_length("demonstratedCriterionIds")<=30),
 result text NOT NULL CHECK(result IN('Passed','Needs improvement')),
 remarks text CHECK(remarks=btrim(remarks) AND char_length(remarks) BETWEEN 1 AND 1000),
 "recordedAt" timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
 UNIQUE("studentId",module,attempt),
 UNIQUE(id,"studentId",module)
);

-- Each attended assignment can support only one evaluation of its module. Retain
-- the attendance version/mark at assessment time even after a later correction.
CREATE TABLE public.module_checklist_attendance (
 "attemptId" uuid NOT NULL,
 "studentId" uuid NOT NULL,
 module smallint NOT NULL CHECK(module IN(1,2)),
 "assignmentId" uuid NOT NULL,
 "sessionId" uuid NOT NULL,
 "entitlementId" uuid NOT NULL,
 "attendanceVersion" integer NOT NULL CHECK("attendanceVersion">0),
 mark text NOT NULL DEFAULT 'PRESENT' CHECK(mark='PRESENT'),
 PRIMARY KEY("attemptId","assignmentId"),
 UNIQUE("assignmentId"),
 FOREIGN KEY("attemptId","studentId",module) REFERENCES public.module_checklist_attempts(id,"studentId",module) ON DELETE RESTRICT,
 FOREIGN KEY("assignmentId","studentId","sessionId","entitlementId") REFERENCES public.attendance_records("assignmentId","studentId","sessionId","entitlementId") ON DELETE RESTRICT
);

-- A result and its own-Student notification will be inserted in the same write
-- transaction. One row per attempt makes exact operation replay non-duplicating.
CREATE TABLE public.module_checklist_notifications (
 "attemptId" uuid PRIMARY KEY,
 "studentId" uuid NOT NULL,
 module smallint NOT NULL CHECK(module BETWEEN 1 AND 3),
 "createdAt" timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
 FOREIGN KEY("attemptId","studentId",module) REFERENCES public.module_checklist_attempts(id,"studentId",module) ON DELETE RESTRICT
);
CREATE INDEX module_checklist_own_history ON public.module_checklist_attempts("studentId","recordedAt" DESC,id DESC);
CREATE INDEX module_checklist_own_notifications ON public.module_checklist_notifications("studentId","createdAt" DESC,"attemptId" DESC);

ALTER TABLE public.module_checklist_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.module_checklist_attendance ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.module_checklist_notifications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.module_checklist_attempts,public.module_checklist_attendance,public.module_checklist_notifications FROM PUBLIC,oak_runtime,oak_enrollment_owner;
DO $acl$
DECLARE platform_role text;
BEGIN
 FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON public.module_checklist_attempts,public.module_checklist_attendance,public.module_checklist_notifications FROM %I',platform_role);
 END LOOP;
END
$acl$;
COMMIT;
