-- TEMPLATE ONLY: generate privately; never paste plaintext credentials into this file.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s';
SET LOCAL search_path=pg_catalog,public,pg_temp; SET LOCAL TIME ZONE 'UTC';
SELECT set_config('oak.renewal_fixtures.project','exampleprojectref0000',true);
DO $target$ BEGIN
 IF current_user<>'postgres' OR current_database()<>'postgres' OR current_setting('oak.renewal_fixtures.project')<>'exampleprojectref0000' THEN
  RAISE EXCEPTION 'Owner-confirmed development project/postgres required'; END IF;
END $target$;
SELECT pg_advisory_xact_lock(00720261115::bigint);
CREATE SCHEMA IF NOT EXISTS oak_renewal_fixtures AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA oak_renewal_fixtures FROM PUBLIC;
CREATE TABLE IF NOT EXISTS oak_renewal_fixtures.batches(name TEXT PRIMARY KEY CHECK(name='renewal-demo-v1'),definition JSONB NOT NULL,"createdAt" TIMESTAMPTZ NOT NULL DEFAULT now());
REVOKE ALL ON oak_renewal_fixtures.batches FROM PUBLIC;
ALTER TABLE oak_renewal_fixtures.batches ENABLE ROW LEVEL SECURITY;
DO $private$ DECLARE principal TEXT; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role','oak_api','oak_runtime','oak_registration_owner','oak_enrollment_owner','oak_scheduling_owner','oak_attendance_owner') LOOP
  EXECUTE format('REVOKE ALL ON SCHEMA oak_renewal_fixtures FROM %I',principal);
  EXECUTE format('REVOKE ALL ON oak_renewal_fixtures.batches FROM %I',principal);
 END LOOP;
 IF EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname='oak_renewal_fixtures' AND (n.nspowner<>'postgres'::regrole OR EXISTS(SELECT 1 FROM aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a WHERE a.grantee<>n.nspowner)))
 OR EXISTS(SELECT 1 FROM pg_class c WHERE c.oid='oak_renewal_fixtures.batches'::regclass AND (c.relowner<>'postgres'::regrole OR EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee<>c.relowner)))
 OR EXISTS(SELECT 1 FROM pg_policy WHERE polrelid='oak_renewal_fixtures.batches'::regclass) THEN RAISE EXCEPTION 'Unexpected fixture registry security'; END IF;
END $private$;
DO $seed$
DECLARE data JSONB:='__PRIVATE_RENEWAL_FIXTURE_JSON__'::jsonb; previous JSONB; r RECORD; o public.training_offers;
 actor UUID:=(data->>'adminId')::uuid; saved TIMESTAMPTZ(3):=date_trunc('milliseconds',clock_timestamp()-INTERVAL '60 days');
 assessed TIMESTAMPTZ(3); kind public."RegistrationStudentType"; result JSONB; digest TEXT;
BEGIN
 IF data->>'format'<>'1' OR jsonb_array_length(data->'students')<>3 OR NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN RAISE EXCEPTION 'Exact demo manifest and active verified Admin required'; END IF;
 LOCK TABLE public.users,public.registration_applications,public.student_profiles,public.training_offers,public.enrollment_checkouts,public.enrollment_payments,public.student_enrollments,public.package_entitlements,public.enrollment_current_package,public.module_progress,public.module_progress_operations,public.module_progress_revisions IN SHARE ROW EXCLUSIVE MODE;
 SELECT definition INTO previous FROM oak_renewal_fixtures.batches WHERE name='renewal-demo-v1' FOR UPDATE;
 IF previous IS NOT NULL THEN
  IF previous<>data OR EXISTS(SELECT 1 FROM jsonb_array_elements(data->'students') s LEFT JOIN public.users u ON u.id=(s->>'id')::uuid AND u.email=s->>'email' LEFT JOIN public.package_entitlements g ON g.id=(s->>'entitlementId')::uuid AND g."userId"=u.id WHERE u.id IS NULL OR g.id IS NULL) THEN RAISE EXCEPTION 'Existing demo manifest/source differs; stop and review'; END IF;
  RAISE NOTICE 'Existing three renewal demos retained; no expiry, progress or password reset';RETURN;
 END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(data->'students') s JOIN public.users u ON u.id=(s->>'id')::uuid OR lower(u.email)=lower(s->>'email')) THEN RAISE EXCEPTION 'Demo identity collision; existing records are never adopted'; END IF;
 FOR r IN SELECT * FROM jsonb_to_recordset(data->'students') AS x(id UUID,"applicationId" UUID,"profileId" UUID,"checkoutId" UUID,"paymentId" UUID,"enrollmentId" UUID,"entitlementId" UUID,"progressId" UUID,"progressOperationId" UUID,"revisionId" UUID,scenario TEXT,email TEXT,"displayName" TEXT,"passwordHash" TEXT) LOOP
  IF r.scenario NOT IN('repeat-module1','start-module2','experienced') OR r.email<>'renewal.'||r.scenario||'@example.test' OR r."passwordHash"!~'^\$argon2id\$v=19\$m=19456,t=2,p=1\$' THEN RAISE EXCEPTION 'Invalid synthetic credentials/scenario'; END IF;
  SELECT * INTO o FROM public.training_offers WHERE code=CASE r.scenario WHEN 'experienced' THEN 'EXPERIENCED_GROUP_NO_UNIFORM' ELSE 'MODULE_1_GROUP' END AND purpose='FIRST' AND enabled FOR SHARE;
  IF o.id IS NULL THEN RAISE EXCEPTION 'Enabled first Group offers required; existing scheduling demo seed may initialize them'; END IF;
  kind:=CASE r.scenario WHEN 'experienced' THEN 'EXPERIENCED'::public."RegistrationStudentType" ELSE 'NEW_WHITE_BELT'::public."RegistrationStudentType" END;
  INSERT INTO public.users(id,email,"passwordHash","displayName",role,status,"emailVerifiedAt","createdAt","updatedAt") VALUES(r.id,r.email,r."passwordHash",r."displayName",'STUDENT','ACTIVE',saved,saved,saved);
  INSERT INTO public.registration_applications(id,"userId","studentType",stage,status,version,"startOperationId","submitOperationId","submissionHash","submittedAt","approvedAt","createdAt","updatedAt") VALUES(r."applicationId",r.id,kind,'SUBMITTED','APPROVED',1,gen_random_uuid(),gen_random_uuid(),repeat('a',64),saved,saved,saved,saved);
  INSERT INTO public.student_profiles(id,"applicationId","firstName",surname,gender,"dateOfBirth","ageAtSubmission",mobile,"houseAndLot",barangay,municipality,province,"validIdType") VALUES(r."profileId",r."applicationId",'DEMO Renewal',r.scenario,'female',(saved AT TIME ZONE 'Asia/Manila')::date-INTERVAL '20 years 1 month',20,'9170000000','SYNTHETIC ONLY','SYNTHETIC ONLY','Taguig','Metro Manila','school-id');
  INSERT INTO public.enrollment_checkouts(id,"userId","applicationId","offerId","offerVersion","offerCode","studentType","amountDueCentavos","includesUniform","paidSessions","bonusSessions","classMinutes",frequency,availability,program,"destinationSnapshot","operationId","payloadHash","createdAt") VALUES(r."checkoutId",r.id,r."applicationId",o.id,o.version,o.code,kind,o."amountDueCentavos",o."includesUniform",o."paidSessions",o."bonusSessions",o."classMinutes",2,'weekday',CASE r.scenario WHEN 'experienced' THEN 'mixed' ELSE NULL END,jsonb_build_object('mode','synthetic','gcash',jsonb_build_object('payeeName','DEMO ONLY','assetVersion',repeat('a',64)),'qrPh',jsonb_build_object('payeeName','DEMO ONLY','assetVersion',repeat('b',64))),gen_random_uuid(),repeat('b',64),saved);
  INSERT INTO public.enrollment_payments(id,"userId","checkoutId","amountSentCentavos",method,reference,"canonicalReference","operationId","payloadHash","createdAt") VALUES(r."paymentId",r.id,r."checkoutId",o."amountDueCentavos",'GCASH','RENEWAL-DEMO-'||r."paymentId",'RENEWAL-DEMO-'||upper(r."paymentId"::text),gen_random_uuid(),repeat('c',64),saved);
  UPDATE public.enrollment_payments SET status='CONFIRMED',version=2,"decisionOperationId"=gen_random_uuid(),"decisionHash"=repeat('d',64),"decidedBy"=actor,"decidedAt"=saved WHERE id=r."paymentId";
  INSERT INTO public.student_enrollments(id,"userId","applicationId","paymentId") VALUES(r."enrollmentId",r.id,r."applicationId",r."paymentId");
  UPDATE public.registration_applications SET status='ENROLLED',version=2,"updatedAt"=saved WHERE id=r."applicationId";
  INSERT INTO public.package_entitlements(id,"enrollmentId","userId","startsAt","endsAt") VALUES(r."entitlementId",r."enrollmentId",r.id,saved,public.oak_package_month_end(saved));
  IF r.scenario='start-module2' THEN
   -- Synthetic assessed history, not a claim that a real academy assessment occurred.
   assessed:=saved+INTERVAL '7 days';
   INSERT INTO public.module_progress(id,"enrollmentId","userId",module,"createdAt","updatedAt") VALUES(r."progressId",r."enrollmentId",r.id,1,assessed,assessed);
   result:=jsonb_build_object('operationId',r."progressOperationId",'studentId',r.id,'progressId',r."progressId",'revisionId',r."revisionId",'progress',jsonb_build_object('module',1,'version',2,'state','Completed','completedAt',to_char(assessed AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),'recordedAt',to_char(assessed AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
   digest:=encode(sha256(convert_to(jsonb_build_object('studentId',r.id,'module',1,'action','COMPLETE','version',1,'note','Synthetic renewal fixture assessment.','confirmed',true)::text,'UTF8')),'hex');
   INSERT INTO public.module_progress_operations("operationId","actorId","enrollmentId","userId",module,action,"expectedVersion","requestHash",receipt,"createdAt") VALUES(r."progressOperationId",actor,r."enrollmentId",r.id,1,'COMPLETE',1,digest,result,assessed);
   UPDATE public.module_progress SET state='COMPLETED',version=2,"completedAt"=assessed,"latestRevisionId"=r."revisionId","updatedAt"=assessed WHERE id=r."progressId";
   INSERT INTO public.module_progress_revisions(id,"progressId","enrollmentId","userId",module,version,"oldState","newState","sourcePaymentId","actorId","operationId",action,"expectedVersion",note,"dependencySnapshot","createdAt") VALUES(r."revisionId",r."progressId",r."enrollmentId",r.id,1,2,'IN_PROGRESS','COMPLETED',r."paymentId",actor,r."progressOperationId",'COMPLETE',1,'Synthetic renewal fixture assessment.','{}',assessed);
  END IF;
 END LOOP;
 INSERT INTO oak_renewal_fixtures.batches(name,definition) VALUES('renewal-demo-v1',data);
 RAISE NOTICE 'Created three renewal demos: expired first packages, no attendance deductions, no OTP/Storage/outcomes/renewal claims';
END $seed$;
SELECT s->>'email' AS email,s->>'scenario' AS scenario,'Expired first package; ready to test renewal' AS result FROM oak_renewal_fixtures.batches b CROSS JOIN LATERAL jsonb_array_elements(b.definition->'students') s WHERE b.name='renewal-demo-v1';
COMMIT;
