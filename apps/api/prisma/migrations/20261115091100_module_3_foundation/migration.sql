-- Feature 008: private evaluation and promotion history.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.module_3_evaluations (
  id uuid PRIMARY KEY,
  "enrollmentId" uuid NOT NULL,
  "userId" uuid NOT NULL,
  "actorId" uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  "operationId" uuid NOT NULL UNIQUE,
  attempt integer NOT NULL CHECK (attempt > 0),
  result text NOT NULL CHECK (result IN ('Passed', 'Failed')),
  "recordedAt" timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  UNIQUE ("enrollmentId", attempt),
  UNIQUE (id, "enrollmentId", "userId", result),
  FOREIGN KEY ("enrollmentId", "userId")
    REFERENCES public.student_enrollments(id, "userId") ON DELETE RESTRICT
);

CREATE TABLE public.yellow_belt_promotions (
  id uuid PRIMARY KEY,
  "enrollmentId" uuid NOT NULL UNIQUE,
  "userId" uuid NOT NULL UNIQUE,
  "actorId" uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  "operationId" uuid NOT NULL UNIQUE,
  "evaluationId" uuid NOT NULL UNIQUE,
  result text NOT NULL DEFAULT 'Passed' CHECK (result = 'Passed'),
  "promotedAt" timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  FOREIGN KEY ("evaluationId", "enrollmentId", "userId", result)
    REFERENCES public.module_3_evaluations(id, "enrollmentId", "userId", result) ON DELETE RESTRICT
);

ALTER TABLE public.module_3_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.yellow_belt_promotions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.module_3_evaluations, public.yellow_belt_promotions FROM PUBLIC, oak_runtime;

DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON public.module_3_evaluations, public.yellow_belt_promotions FROM %I', platform_role);
  END LOOP;
END
$acl$;
COMMIT;
