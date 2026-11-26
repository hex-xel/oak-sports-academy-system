-- Owner-run development only. Stop API/close demo app before preview/apply.
-- Remove only listed private objects through Storage UI/API, never DELETE storage.objects.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s';
SET LOCAL search_path=pg_catalog,public,pg_temp; SET LOCAL TIME ZONE 'UTC';
SELECT set_config('oak.renewal_fixtures.project','exampleprojectref0000',true);
SELECT set_config('oak.renewal_fixtures.cleanup','PREVIEW',true);
SELECT set_config('oak.renewal_fixtures.storage','NOT_CONFIRMED',true);
CREATE TEMP TABLE renewal_cleanup_result(result TEXT,fingerprint TEXT,records BIGINT) ON COMMIT DROP;
CREATE TEMP TABLE renewal_cleanup_inventory(source TEXT,row_data JSONB) ON COMMIT DROP;
DO $cleanup$
DECLARE data JSONB; t TEXT; rows_count BIGINT; fingerprint TEXT; present BOOLEAN; allowed_module UUID; allowed_operation UUID; allowed_revision UUID;
BEGIN
 IF current_user<>'postgres' OR current_database()<>'postgres' OR current_setting('oak.renewal_fixtures.project')<>'exampleprojectref0000' THEN RAISE EXCEPTION 'Owner-confirmed development project/postgres required'; END IF;
 PERFORM pg_advisory_xact_lock(00720261115::bigint);
 IF to_regclass('oak_renewal_fixtures.batches') IS NULL THEN INSERT INTO renewal_cleanup_result VALUES('No registry; nothing deleted',NULL,0);RETURN; END IF;
 IF EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname='oak_renewal_fixtures' AND (n.nspowner<>'postgres'::regrole OR EXISTS(SELECT 1 FROM aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a WHERE a.grantee<>n.nspowner)))
 OR EXISTS(SELECT 1 FROM pg_class c WHERE c.oid='oak_renewal_fixtures.batches'::regclass AND (c.relowner<>'postgres'::regrole OR NOT c.relrowsecurity OR EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee<>c.relowner)))
 OR EXISTS(SELECT 1 FROM pg_policy WHERE polrelid='oak_renewal_fixtures.batches'::regclass) THEN RAISE EXCEPTION 'Registry security changed; nothing deleted'; END IF;
 SELECT definition INTO data FROM oak_renewal_fixtures.batches WHERE name='renewal-demo-v1' FOR UPDATE;
 IF data IS NULL THEN INSERT INTO renewal_cleanup_result VALUES('No registered batch; nothing deleted',NULL,0);RETURN; END IF;
 IF data->>'format'<>'1' OR jsonb_array_length(data->'students')<>3 THEN RAISE EXCEPTION 'Exact three-account manifest required'; END IF;
 CREATE TEMP TABLE renewal_cleanup_members ON COMMIT DROP AS SELECT (s->>'id')::uuid AS id,s->>'email' AS email,s->>'passwordHash' AS password_hash,
  (s->>'applicationId')::uuid AS app,(s->>'profileId')::uuid AS profile,(s->>'checkoutId')::uuid AS checkout,(s->>'paymentId')::uuid AS payment,
  (s->>'enrollmentId')::uuid AS enrollment,(s->>'entitlementId')::uuid AS grant_id FROM jsonb_array_elements(data->'students') s;
 SELECT (s->>'progressId')::uuid,(s->>'progressOperationId')::uuid,(s->>'revisionId')::uuid INTO allowed_module,allowed_operation,allowed_revision FROM jsonb_array_elements(data->'students') s WHERE s->>'scenario'='start-module2';
 FOREACH t IN ARRAY ARRAY['users','sessions','sign_in_attempts','registration_applications','student_profiles','enrollment_checkouts','enrollment_payments','payment_receipts','student_enrollments','package_entitlements','enrollment_current_package','renewal_checkout_context','module_progress','module_progress_operations','module_progress_revisions'] LOOP
  EXECUTE format('LOCK TABLE public.%I IN SHARE ROW EXCLUSIVE MODE',t);
 END LOOP;
 IF EXISTS(SELECT 1 FROM renewal_cleanup_members m
  LEFT JOIN public.users u ON u.id=m.id AND u.email=m.email AND u."passwordHash"=m.password_hash AND u.role='STUDENT'
  LEFT JOIN public.registration_applications a ON a.id=m.app AND a."userId"=m.id
  LEFT JOIN public.student_profiles profile ON profile.id=m.profile AND profile."applicationId"=m.app
  LEFT JOIN public.enrollment_checkouts c ON c.id=m.checkout AND c."userId"=m.id AND c."applicationId"=m.app AND c.purpose='FIRST'
  LEFT JOIN public.enrollment_payments p ON p.id=m.payment AND p."userId"=m.id AND p."checkoutId"=m.checkout AND p.status='CONFIRMED'
  LEFT JOIN public.student_enrollments e ON e.id=m.enrollment AND e."userId"=m.id AND e."paymentId"=m.payment
  LEFT JOIN public.package_entitlements g ON g.id=m.grant_id AND g."userId"=m.id AND g."enrollmentId"=m.enrollment AND g.kind='FIRST' AND g."usedSessions"=0
  LEFT JOIN public.enrollment_current_package ptr ON ptr."enrollmentId"=m.enrollment AND ptr."userId"=m.id AND ptr."entitlementId"=m.grant_id AND ptr.version=1 AND ptr."cycleNumber"=0
  WHERE u.id IS NULL OR a.id IS NULL OR profile.id IS NULL OR c.id IS NULL OR p.id IS NULL OR e.id IS NULL OR g.id IS NULL OR ptr."enrollmentId" IS NULL) THEN RAISE EXCEPTION 'Seed graph changed beyond reviewed scope; nothing deleted'; END IF;
 -- Only the synthetic assessment generated in this manifest is removable; later assessment history is not adopted.
 IF EXISTS(SELECT 1 FROM public.module_progress p JOIN renewal_cleanup_members m ON m.id=p."userId" WHERE p.id<>allowed_module OR p.version<>2 OR p.state<>'COMPLETED' OR p."latestRevisionId"<>allowed_revision)
 OR EXISTS(SELECT 1 FROM public.module_progress_operations p JOIN renewal_cleanup_members m ON m.id=p."userId" WHERE p."operationId"<>allowed_operation)
 OR EXISTS(SELECT 1 FROM public.module_progress_revisions p JOIN renewal_cleanup_members m ON m.id=p."userId" WHERE p.id<>allowed_revision)
 OR NOT EXISTS(SELECT 1 FROM public.module_progress WHERE id=allowed_module AND "latestRevisionId"=allowed_revision) THEN RAISE EXCEPTION 'Module history outside exact seeded assessment; nothing deleted'; END IF;
 IF EXISTS(SELECT 1 FROM public.enrollment_payments p JOIN renewal_cleanup_members m ON m.id=p."userId" WHERE p.id<>m.payment AND (p.purpose<>'RENEWAL' OR p.status<>'PENDING'))
 OR EXISTS(SELECT 1 FROM public.enrollment_checkouts c JOIN renewal_cleanup_members m ON m.id=c."userId" WHERE c.id<>m.checkout AND (c.purpose<>'RENEWAL' OR c."applicationId"<>m.app))
 OR EXISTS(SELECT 1 FROM public.renewal_checkout_context c JOIN renewal_cleanup_members m ON m.id=c."userId" WHERE c."enrollmentId"<>m.enrollment OR c."predecessorId"<>m.grant_id)
 OR EXISTS(SELECT 1 FROM public.package_entitlements p JOIN renewal_cleanup_members m ON m.id=p."userId" WHERE p.id<>m.grant_id) THEN RAISE EXCEPTION 'Only first source plus reviewed Pending renewal children are supported'; END IF;
 -- No shared scheduling, attendance, medical, activation or provider-delivery histories are deleted here.
 FOREACH t IN ARRAY ARRAY['session_assignments','attendance_records','absence_requests','absence_evidence','medical_carry_credits','medical_credit_redemptions'] LOOP
  EXECUTE format('LOCK TABLE public.%I IN SHARE ROW EXCLUSIVE MODE',t);
  EXECUTE format('SELECT EXISTS(SELECT 1 FROM public.%I r JOIN renewal_cleanup_members m ON m.id=r."studentId")',t) INTO present;
  IF present THEN RAISE EXCEPTION 'Scheduling/attendance/medical history exists; separate owner review required'; END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM public.renewal_activations r JOIN renewal_cleanup_members m ON m.id=r."userId")
 OR EXISTS(SELECT 1 FROM public.payment_outcomes r JOIN renewal_cleanup_members m ON m.id=r."userId")
 OR EXISTS(SELECT 1 FROM public.registration_documents r JOIN renewal_cleanup_members m ON m.app=r."applicationId") THEN RAISE EXCEPTION 'Unsupported activation/delivery/document history; nothing deleted'; END IF;
 FOREACH t IN ARRAY ARRAY['users','sessions','sign_in_attempts','registration_applications','student_profiles','enrollment_checkouts','enrollment_payments','payment_receipts','student_enrollments','package_entitlements','enrollment_current_package','renewal_checkout_context','module_progress','module_progress_operations','module_progress_revisions'] LOOP
  EXECUTE format('INSERT INTO renewal_cleanup_inventory SELECT %L,to_jsonb(r) FROM public.%I r JOIN renewal_cleanup_members m ON %s',t,t,
   CASE WHEN t='users' THEN 'r.id=m.id' WHEN t='sign_in_attempts' THEN 'lower(r.email)=lower(m.email)' WHEN t='student_profiles' THEN 'r."applicationId"=m.app' ELSE 'r."userId"=m.id' END);
 END LOOP;
 SELECT count(*),encode(sha256(convert_to(data::text||coalesce(string_agg(source||row_data::text,'' ORDER BY source,row_data::text),''),'UTF8')),'hex') INTO rows_count,fingerprint FROM renewal_cleanup_inventory;
 IF current_setting('oak.renewal_fixtures.cleanup')='PREVIEW' THEN INSERT INTO renewal_cleanup_result VALUES('PREVIEW ONLY; inspect counts/receipt keys; no records deleted',fingerprint,rows_count);RETURN; END IF;
 IF current_setting('oak.renewal_fixtures.cleanup')<>fingerprint THEN RAISE EXCEPTION 'Exact current preview fingerprint required; nothing deleted'; END IF;
 IF EXISTS(SELECT 1 FROM renewal_cleanup_inventory WHERE source='payment_receipts') THEN
  IF current_setting('oak.renewal_fixtures.storage')<>'API_STOPPED_AND_LISTED_FILES_REMOVED' THEN RAISE EXCEPTION 'Stop API and remove only previewed private objects through Storage before confirming'; END IF;
  IF EXISTS(SELECT 1 FROM public.payment_receipts r JOIN renewal_cleanup_members m ON m.id=r."userId" WHERE r."createdAt">clock_timestamp()-INTERVAL '2 minutes' OR r."cleanupNotBefore">clock_timestamp()) THEN RAISE EXCEPTION 'Receipt quiescence window has not elapsed'; END IF;
  IF to_regclass('storage.objects') IS NULL THEN RAISE EXCEPTION 'Private Storage inventory unavailable; nothing deleted'; END IF;
  EXECUTE 'SELECT EXISTS(SELECT 1 FROM storage.objects o JOIN public.payment_receipts r ON r."objectKey"=o.name JOIN renewal_cleanup_members m ON m.id=r."userId" WHERE o.bucket_id=''registration-documents'')' INTO present;
  IF present THEN RAISE EXCEPTION 'Listed private Storage objects still exist; no DB records deleted'; END IF;
 END IF;
 DELETE FROM public.sessions r USING renewal_cleanup_members m WHERE r."userId"=m.id;
 DELETE FROM public.sign_in_attempts r USING renewal_cleanup_members m WHERE lower(r.email)=lower(m.email);
 DELETE FROM public.payment_receipts r USING renewal_cleanup_members m WHERE r."userId"=m.id;
 DELETE FROM public.module_progress_revisions WHERE id=allowed_revision;
 DELETE FROM public.module_progress WHERE id=allowed_module;
 DELETE FROM public.module_progress_operations WHERE "operationId"=allowed_operation;
 DELETE FROM public.renewal_checkout_context r USING renewal_cleanup_members m WHERE r."userId"=m.id;
 DELETE FROM public.enrollment_current_package r USING renewal_cleanup_members m WHERE r."userId"=m.id;
 DELETE FROM public.package_entitlements r USING renewal_cleanup_members m WHERE r.id=m.grant_id;
 DELETE FROM public.student_enrollments r USING renewal_cleanup_members m WHERE r.id=m.enrollment;
 DELETE FROM public.enrollment_payments r USING renewal_cleanup_members m WHERE r."userId"=m.id;
 DELETE FROM public.enrollment_checkouts r USING renewal_cleanup_members m WHERE r."userId"=m.id;
 DELETE FROM public.student_profiles r USING renewal_cleanup_members m WHERE r.id=m.profile;
 DELETE FROM public.registration_applications r USING renewal_cleanup_members m WHERE r.id=m.app;
 DELETE FROM public.users r USING renewal_cleanup_members m WHERE r.id=m.id AND r.email=m.email;
 DELETE FROM oak_renewal_fixtures.batches WHERE name='renewal-demo-v1' AND definition=data;
 INSERT INTO renewal_cleanup_result VALUES('Three owned renewal demos removed; scheduling demos/shared history/audit chain retained',fingerprint,rows_count);
END $cleanup$;
SELECT * FROM renewal_cleanup_result;
SELECT source,count(*) AS records FROM renewal_cleanup_inventory GROUP BY source ORDER BY source;
SELECT row_data->>'id' AS receipt_id,'registration-documents' AS bucket,row_data->>'objectKey' AS exact_private_object_key FROM renewal_cleanup_inventory WHERE source='payment_receipts' ORDER BY row_data->>'id';
COMMIT;
