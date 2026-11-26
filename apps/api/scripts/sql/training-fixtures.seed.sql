-- TEMPLATE: use the offline generator; save its private output in Supabase SQL Editor.
-- Owner must verify the selected project before replacing the confirmation below.
-- Synthetic structural fixtures only: no OTP, uploaded document, receipt or email delivery.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = pg_catalog, public, pg_temp;
SET LOCAL TIME ZONE 'UTC';
SELECT set_config('oak.fixtures.project_confirmation', 'REPLACE_WITH_CONFIRMED_DEVELOPMENT_PROJECT_REF', true);
DO $guard$
BEGIN
 IF current_user <> 'postgres' OR current_database() <> 'postgres' OR
    current_setting('oak.fixtures.project_confirmation') <> 'exampleprojectref0000' THEN
  RAISE EXCEPTION 'Owner-confirmed development project and postgres SQL Editor role required';
 END IF;
END $guard$;
SELECT pg_advisory_xact_lock(00520261112::bigint);
CREATE SCHEMA IF NOT EXISTS oak_training_fixtures AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA oak_training_fixtures FROM PUBLIC;
CREATE TABLE IF NOT EXISTS oak_training_fixtures.batches (
 name text PRIMARY KEY CHECK (name = 'training-demo-v1'),
 definition jsonb NOT NULL,
 "createdAt" timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON TABLE oak_training_fixtures.batches FROM PUBLIC;
ALTER TABLE oak_training_fixtures.batches ENABLE ROW LEVEL SECURITY;
DO $registry$
DECLARE principal text;
BEGIN
 -- Supabase installations may grant platform roles through default privileges.
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
  ('anon','authenticated','service_role','oak_api','oak_runtime','oak_registration_owner','oak_enrollment_owner','oak_scheduling_owner')
 LOOP
  EXECUTE format('REVOKE ALL ON SCHEMA oak_training_fixtures FROM %I',principal);
  EXECUTE format('REVOKE ALL ON TABLE oak_training_fixtures.batches FROM %I',principal);
 END LOOP;
 IF EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname='oak_training_fixtures' AND
   (n.nspowner<> 'postgres'::regrole OR EXISTS(SELECT 1 FROM aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a WHERE a.grantee<>n.nspowner))) OR
    EXISTS (SELECT 1 FROM pg_class c WHERE c.oid='oak_training_fixtures.batches'::regclass AND
   (c.relowner<>'postgres'::regrole OR EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee<>c.relowner))) OR
    EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='oak_training_fixtures.batches'::regclass) THEN
  RAISE EXCEPTION 'Fixture registry owner, grants or policies are unexpected; stop and review';
 END IF;
END $registry$;
DO $seed$
DECLARE
 data jsonb := '__PRIVATE_FIXTURE_JSON__'::jsonb;
 previous jsonb;
 r record;
 offer public.training_offers;
 actor uuid := (data->>'adminId')::uuid;
 instant timestamptz := date_trunc('milliseconds', clock_timestamp());
 today date := (instant AT TIME ZONE 'Asia/Manila')::date;
 birth date;
 kind public."RegistrationStudentType";
 uid uuid; app uuid; checkout uuid; payment uuid; enrollment uuid;
BEGIN
 -- Prevent concurrent API writes from racing collisions or partially constructing fixtures.
 LOCK TABLE public.users, public.registration_applications, public.student_profiles,
  public.training_offers, public.enrollment_checkouts, public.enrollment_payments,
  public.student_enrollments, public.package_entitlements IN SHARE ROW EXCLUSIVE MODE;
 IF data->>'format' <> '1' OR jsonb_array_length(data->'students') <> 256 THEN
  RAISE EXCEPTION 'Unexpected fixture manifest';
 END IF;
 SELECT definition INTO previous FROM oak_training_fixtures.batches WHERE name='training-demo-v1';
 IF previous IS NOT NULL THEN
  IF previous IS DISTINCT FROM data OR EXISTS (
   SELECT 1 FROM jsonb_array_elements(data->'students') s
   LEFT JOIN public.users u ON u.id=(s->>'id')::uuid AND u.email=s->>'email'
   LEFT JOIN public.package_entitlements g ON g.id=(s->>'entitlementId')::uuid AND g."userId"=u.id
   WHERE u.id IS NULL OR g.id IS NULL
  ) THEN RAISE EXCEPTION 'Existing fixture manifest differs or records are incomplete; stop and review'; END IF;
  RAISE NOTICE 'Existing 256 fixtures retained. Passwords, profiles, schedules and package validity unchanged.';
  RETURN;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN
  RAISE EXCEPTION 'An existing active verified Admin UUID is required; no Admin is created';
 END IF;
 IF EXISTS (SELECT 1 FROM jsonb_array_elements(data->'students') s JOIN public.users u
   ON u.id=(s->>'id')::uuid OR lower(u.email)=lower(s->>'email')) THEN
  RAISE EXCEPTION 'Fixture identity collision; existing accounts will not be adopted or changed';
 END IF;
 FOR r IN SELECT * FROM jsonb_to_recordset(data->'students') AS s(
  id uuid, "applicationId" uuid, "checkoutId" uuid, "paymentId" uuid, "enrollmentId" uuid, "entitlementId" uuid,
  age integer, program text, availability text, frequency integer, code text, email text, "displayName" text, "passwordHash" text)
 LOOP
  uid:=r.id; app:=r."applicationId"; checkout:=r."checkoutId"; payment:=r."paymentId"; enrollment:=r."enrollmentId";
  IF r."passwordHash" !~ '^\$argon2id\$v=19\$m=19456,t=2,p=1\$' OR r.email !~ '^training\.[a-z0-9-]+@example\.test$' THEN
   RAISE EXCEPTION 'Invalid private fixture credentials';
  END IF;
  SELECT * INTO offer FROM public.training_offers WHERE code=r.code AND enabled FOR SHARE;
  IF offer.id IS NULL THEN RAISE EXCEPTION 'Required enabled Group offers missing; configure the existing training catalog first'; END IF;
  kind:=CASE WHEN r.program IS NULL THEN 'NEW_WHITE_BELT' ELSE 'EXPERIENCED' END;
  birth:=(today - make_interval(years=>r.age, months=>1))::date;
  INSERT INTO public.users (id,email,"passwordHash","displayName",role,status,"emailVerifiedAt","createdAt","updatedAt")
   VALUES(uid,r.email,r."passwordHash",r."displayName",'STUDENT','ACTIVE',instant,instant,instant);
  INSERT INTO public.registration_applications (id,"userId","studentType",stage,status,version,"startOperationId","submitOperationId",
   "submissionHash","submittedAt","approvedAt","createdAt","updatedAt")
   VALUES(app,uid,kind,'SUBMITTED','APPROVED',1,gen_random_uuid(),gen_random_uuid(),repeat('a',64),instant,instant,instant,instant);
  INSERT INTO public.student_profiles (id,"applicationId","firstName",surname,gender,"dateOfBirth","ageAtSubmission",mobile,
   "houseAndLot",barangay,municipality,province,"validIdType","guardianName","guardianRelationship","guardianOccupation","guardianContact")
   VALUES(gen_random_uuid(),app,'DEMO',r."displayName",'female',birth,extract(year FROM age(today,birth))::int,'9170000000',
    'SYNTHETIC ONLY','SYNTHETIC ONLY','Taguig','Metro Manila','school-id',
    CASE WHEN r.age<18 THEN 'DEMO Guardian' END, CASE WHEN r.age<18 THEN 'parent' END,
    CASE WHEN r.age<18 THEN 'SYNTHETIC ONLY' END, CASE WHEN r.age<18 THEN '9170000000' END);
  INSERT INTO public.enrollment_checkouts (id,"userId","applicationId","offerId","offerVersion","offerCode","studentType",
   "amountDueCentavos","includesUniform","paidSessions","bonusSessions","classMinutes",frequency,availability,program,
   "destinationSnapshot","operationId","payloadHash")
   VALUES(checkout,uid,app,offer.id,offer.version,offer.code,kind,offer."amountDueCentavos",offer."includesUniform",
    offer."paidSessions",offer."bonusSessions",offer."classMinutes",r.frequency,r.availability,r.program,
    jsonb_build_object('mode','synthetic','gcash',jsonb_build_object('payeeName','DEMO ONLY','assetVersion',repeat('a',64)),
     'qrPh',jsonb_build_object('payeeName','DEMO ONLY','assetVersion',repeat('b',64))),gen_random_uuid(),repeat('b',64));
  -- Keep constraints/triggers enabled. Terminal fixture decisions do not call delivery procedures.
  INSERT INTO public.enrollment_payments (id,"userId","checkoutId","amountSentCentavos",method,reference,"canonicalReference","operationId","payloadHash")
   VALUES(payment,uid,checkout,offer."amountDueCentavos",'GCASH','DEMO-'||payment,'DEMO-'||upper(payment::text),gen_random_uuid(),repeat('c',64));
  UPDATE public.enrollment_payments SET status='CONFIRMED',version=2,"decisionOperationId"=gen_random_uuid(),
   "decisionHash"=repeat('d',64),"decidedBy"=actor,"decidedAt"=instant WHERE id=payment;
  INSERT INTO public.student_enrollments (id,"userId","applicationId","paymentId") VALUES(enrollment,uid,app,payment);
  -- Match the real confirmation lifecycle so Home recognizes the synthetic paid package.
  UPDATE public.registration_applications SET status='ENROLLED',version=version+1,"updatedAt"=instant WHERE id=app AND status='APPROVED';
  INSERT INTO public.package_entitlements (id,"enrollmentId","userId","startsAt","endsAt")
   VALUES(r."entitlementId",enrollment,uid,instant,public.oak_package_month_end(instant));
 END LOOP;
 INSERT INTO oak_training_fixtures.batches(name,definition) VALUES('training-demo-v1',data);
 RAISE NOTICE 'Created 256 DEMO Students; one calendar month from now, 10 sessions each. No email or Storage objects created.';
END $seed$;
SELECT name AS batch, jsonb_array_length(definition->'students') AS registered_students,
 'Seed complete; existing fixtures are never reset' AS result
 FROM oak_training_fixtures.batches WHERE name='training-demo-v1';
COMMIT;

-- Owner-run repair for the original registered DEMO seed only. No reseed/reset.
-- Can be appended to an older saved seed query for future reuse.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
SET LOCAL search_path=pg_catalog,public,pg_temp;
SELECT set_config('oak.fixtures.project_confirmation','exampleprojectref0000',true);
DO $repair$
DECLARE data jsonb; changed integer;
BEGIN
 IF current_user<>'postgres' OR current_database()<>'postgres' OR
    current_setting('oak.fixtures.project_confirmation')<>'exampleprojectref0000' THEN
  RAISE EXCEPTION 'Owner-confirmed development project and postgres SQL Editor role required';
 END IF;
 PERFORM pg_advisory_xact_lock(00520261112::bigint);
 IF to_regclass('oak_training_fixtures.batches') IS NULL THEN RAISE EXCEPTION 'Original fixture registry required'; END IF;
 IF EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname='oak_training_fixtures' AND
   (n.nspowner<>'postgres'::regrole OR EXISTS(SELECT 1 FROM aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a WHERE a.grantee<>n.nspowner))) OR
    EXISTS (SELECT 1 FROM pg_class c WHERE c.oid='oak_training_fixtures.batches'::regclass AND
   (c.relowner<>'postgres'::regrole OR NOT c.relrowsecurity OR EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee<>c.relowner))) OR
    EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='oak_training_fixtures.batches'::regclass) THEN
  RAISE EXCEPTION 'Fixture registry owner, grants or policies changed; stop and review';
 END IF;
 SELECT definition INTO data FROM oak_training_fixtures.batches WHERE name='training-demo-v1' FOR UPDATE;
 IF data IS NULL OR data->>'format'<>'1' OR jsonb_array_length(data->'students')<>256 THEN RAISE EXCEPTION 'Exact registered fixture manifest required'; END IF;
 LOCK TABLE public.users,public.registration_applications,public.enrollment_checkouts,public.enrollment_payments,
  public.student_enrollments,public.package_entitlements IN SHARE ROW EXCLUSIVE MODE;
 IF EXISTS (
  SELECT 1 FROM jsonb_array_elements(data->'students') s
  LEFT JOIN public.users u ON u.id=(s->>'id')::uuid AND u.email=s->>'email' AND u.role='STUDENT'
  LEFT JOIN public.registration_applications a ON a.id=(s->>'applicationId')::uuid AND a."userId"=u.id AND a.stage='SUBMITTED' AND a.status IN('APPROVED','ENROLLED')
  LEFT JOIN public.enrollment_checkouts c ON c.id=(s->>'checkoutId')::uuid AND c."userId"=u.id AND c."applicationId"=a.id
  LEFT JOIN public.enrollment_payments p ON p.id=(s->>'paymentId')::uuid AND p."userId"=u.id AND p."checkoutId"=c.id AND p.status='CONFIRMED'
  LEFT JOIN public.student_enrollments e ON e.id=(s->>'enrollmentId')::uuid AND e."userId"=u.id AND e."applicationId"=a.id AND e."paymentId"=p.id
  LEFT JOIN public.package_entitlements g ON g.id=(s->>'entitlementId')::uuid AND g."enrollmentId"=e.id AND g."userId"=u.id
  WHERE u.id IS NULL OR a.id IS NULL OR c.id IS NULL OR p.id IS NULL OR e.id IS NULL OR g.id IS NULL OR a.version=2147483647
 ) THEN RAISE EXCEPTION 'Owned confirmed fixture graph changed; nothing repaired'; END IF;
 UPDATE public.registration_applications a SET status='ENROLLED',version=a.version+1,"updatedAt"=clock_timestamp()
 FROM jsonb_array_elements(data->'students') s
 WHERE a.id=(s->>'applicationId')::uuid AND a."userId"=(s->>'id')::uuid AND a.status='APPROVED';
 GET DIAGNOSTICS changed=ROW_COUNT;
 RAISE NOTICE 'Repaired % registered DEMO applications. Real accounts, payments, grants and schedules unchanged.',changed;
END $repair$;
SELECT count(*) AS enrolled_demo_applications
 FROM oak_training_fixtures.batches b CROSS JOIN LATERAL jsonb_array_elements(b.definition->'students') s
 JOIN public.registration_applications a ON a.id=(s->>'applicationId')::uuid AND a."userId"=(s->>'id')::uuid
 WHERE b.name='training-demo-v1' AND a.status='ENROLLED';
COMMIT;
