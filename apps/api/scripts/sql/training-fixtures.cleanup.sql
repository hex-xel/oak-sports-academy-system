-- Save in Supabase SQL Editor separately from the private generated seed SQL.
-- First run PREVIEW. Review the counts, then replace PREVIEW with its fingerprint.
-- Cancel future classes containing these Students through Admin before cleanup.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = pg_catalog, public, pg_temp;
SET LOCAL TIME ZONE 'UTC';
SELECT set_config('oak.fixtures.project_confirmation', 'REPLACE_WITH_CONFIRMED_DEVELOPMENT_PROJECT_REF', true);
SELECT set_config('oak.fixtures.cleanup_confirmation', 'PREVIEW', true);
CREATE TEMP TABLE training_fixture_cleanup_result (
 result text, students integer, sessions bigint, sign_in_attempts bigint,
 assignments bigint, unfinished_assignments bigint, fingerprint text
) ON COMMIT DROP;
DO $cleanup$
DECLARE
 data jsonb;
 fingerprint text;
 active_count bigint;
 assignment_count bigint;
 session_count bigint;
 attempt_count bigint;
 attendance_table text;
 has_attendance boolean;
BEGIN
 IF current_user <> 'postgres' OR current_database() <> 'postgres' OR
    current_setting('oak.fixtures.project_confirmation') <> 'exampleprojectref0000' THEN
  RAISE EXCEPTION 'Owner-confirmed development project and postgres SQL Editor role required';
 END IF;
 PERFORM pg_advisory_xact_lock(00520261112::bigint);
 IF to_regclass('oak_training_fixtures.batches') IS NULL THEN
  INSERT INTO training_fixture_cleanup_result(result,students) VALUES('No fixture registry; nothing deleted',0);
  RETURN;
 END IF;
 IF EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname='oak_training_fixtures' AND
   (n.nspowner<>'postgres'::regrole OR EXISTS(SELECT 1 FROM aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a WHERE a.grantee<>n.nspowner))) OR
    EXISTS (SELECT 1 FROM pg_class c WHERE c.oid='oak_training_fixtures.batches'::regclass AND
   (c.relowner<>'postgres'::regrole OR NOT c.relrowsecurity OR EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee<>c.relowner))) OR
    EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='oak_training_fixtures.batches'::regclass) THEN
  RAISE EXCEPTION 'Fixture registry owner, grants or policies changed; stop and review';
 END IF;
 SELECT definition INTO data FROM oak_training_fixtures.batches WHERE name='training-demo-v1' FOR UPDATE;
 IF data IS NULL THEN
  INSERT INTO training_fixture_cleanup_result(result,students) VALUES('No registered batch; nothing deleted',0);
  RETURN;
 END IF;
 IF data->>'format'<>'1' OR jsonb_array_length(data->'students')<>256 THEN RAISE EXCEPTION 'Unknown fixture manifest'; END IF;
 fingerprint:=encode(sha256(convert_to(data::text,'UTF8')),'hex');
 CREATE TEMP TABLE training_fixture_members ON COMMIT DROP AS
  SELECT (s->>'id')::uuid AS id,s->>'email' AS email,(s->>'applicationId')::uuid AS app,
   (s->>'checkoutId')::uuid AS checkout,(s->>'paymentId')::uuid AS payment,
   (s->>'enrollmentId')::uuid AS enrollment,(s->>'entitlementId')::uuid AS grant_id
  FROM jsonb_array_elements(data->'students') s;
 -- Locked preflight and deletion are atomic. Unknown foreign-key dependencies roll back everything.
 LOCK TABLE public.users, public.sessions, public.sign_in_attempts, public.registration_applications,
  public.student_profiles, public.enrollment_checkouts, public.enrollment_payments,
  public.student_enrollments, public.package_entitlements, public.payment_receipts,
  public.registration_documents, public.session_assignments, public.group_training_sessions,
  public.schedule_recipient_events IN SHARE ROW EXCLUSIVE MODE;
 -- The old seed owns FIRST records only. Do not adopt runtime-created module,
 -- renewal or medical history merely because its Student belongs to the manifest.
 FOREACH attendance_table IN ARRAY ARRAY['module_progress','module_progress_operations','module_progress_revisions','renewal_checkout_context','renewal_activations'] LOOP
  IF to_regclass('public.'||attendance_table) IS NOT NULL THEN
   EXECUTE format('LOCK TABLE public.%I IN SHARE ROW EXCLUSIVE MODE',attendance_table);
   EXECUTE format('SELECT EXISTS(SELECT 1 FROM public.%I r JOIN training_fixture_members m ON m.id=r."userId")',attendance_table) INTO has_attendance;
   IF has_attendance THEN RAISE EXCEPTION 'DEMO module/renewal history requires separate owner review; nothing deleted'; END IF;
  END IF;
 END LOOP;
 IF to_regclass('public.enrollment_current_package') IS NOT NULL THEN
  LOCK TABLE public.enrollment_current_package IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS(SELECT 1 FROM training_fixture_members m
    LEFT JOIN public.enrollment_current_package c ON c."enrollmentId"=m.enrollment AND c."userId"=m.id
    LEFT JOIN public.package_entitlements p ON p.id=m.grant_id AND p."enrollmentId"=m.enrollment AND p."userId"=m.id
    WHERE c."enrollmentId" IS NULL OR c."entitlementId"<>m.grant_id OR c."cycleNumber"<>0 OR c.version<>1 OR
      p.kind<>'FIRST' OR p."cycleNumber"<>0 OR c."updatedAt" IS DISTINCT FROM p."startsAt") OR
    EXISTS(SELECT 1 FROM public.enrollment_checkouts r JOIN training_fixture_members m ON m.id=r."userId" WHERE r.purpose<>'FIRST') OR
    EXISTS(SELECT 1 FROM public.enrollment_payments r JOIN training_fixture_members m ON m.id=r."userId" WHERE r.purpose<>'FIRST') OR
    EXISTS(SELECT 1 FROM public.package_entitlements r JOIN training_fixture_members m ON m.id=r."userId" WHERE r.kind<>'FIRST') THEN
   RAISE EXCEPTION 'DEMO current/paid cycle differs from its first-only manifest; nothing deleted';
  END IF;
 END IF;
 -- Existing DEMO ownership does not authorize removing attendance/medical history.
 -- Refuse the batch for separate owner review rather than adopting these records.
 FOREACH attendance_table IN ARRAY ARRAY['attendance_records','attendance_revisions','package_session_entries',
  'absence_evidence','absence_requests','absence_decisions','medical_carry_credits','medical_credit_revisions','medical_credit_redemptions'] LOOP
  IF to_regclass('public.'||attendance_table) IS NOT NULL THEN
   EXECUTE format('LOCK TABLE public.%I IN SHARE ROW EXCLUSIVE MODE',attendance_table);
   EXECUTE format('SELECT EXISTS(SELECT 1 FROM public.%I a JOIN training_fixture_members m ON m.id=a."studentId")',attendance_table) INTO has_attendance;
   IF has_attendance THEN RAISE EXCEPTION 'DEMO attendance/medical dependencies require separate owner review; nothing deleted'; END IF;
  END IF;
 END LOOP;
 IF EXISTS (SELECT 1 FROM training_fixture_members m
  LEFT JOIN public.users u ON u.id=m.id AND u.email=m.email AND u.role='STUDENT'
  LEFT JOIN public.registration_applications a ON a.id=m.app AND a."userId"=m.id
  LEFT JOIN public.enrollment_checkouts c ON c.id=m.checkout AND c."userId"=m.id AND c."applicationId"=m.app
  LEFT JOIN public.enrollment_payments p ON p.id=m.payment AND p."userId"=m.id AND p."checkoutId"=m.checkout
  LEFT JOIN public.student_enrollments e ON e.id=m.enrollment AND e."userId"=m.id AND e."paymentId"=m.payment AND e."applicationId"=m.app
  LEFT JOIN public.package_entitlements g ON g.id=m.grant_id AND g."userId"=m.id AND g."enrollmentId"=m.enrollment
  WHERE u.id IS NULL OR a.id IS NULL OR c.id IS NULL OR p.id IS NULL OR e.id IS NULL OR g.id IS NULL) THEN
  RAISE EXCEPTION 'Owned fixture graph no longer matches; stop and review. Nothing deleted';
 END IF;
 IF EXISTS (SELECT 1 FROM public.payment_receipts r JOIN training_fixture_members m ON m.id=r."userId") OR
    EXISTS (SELECT 1 FROM public.registration_documents d JOIN training_fixture_members m ON m.app=d."applicationId") THEN
  RAISE EXCEPTION 'Fixture uploads exist. Review private Storage cleanup separately; SQL must not orphan objects';
 END IF;
 SELECT count(*) INTO active_count FROM public.session_assignments a JOIN training_fixture_members m ON m.id=a."studentId"
  JOIN public.group_training_sessions s ON s.id=a."sessionId"
  WHERE s."endsAt">clock_timestamp() AND (a.state<>'RELEASED' OR s.state<>'CANCELLED');
 SELECT count(*) INTO assignment_count FROM public.session_assignments a JOIN training_fixture_members m ON m.id=a."studentId";
 SELECT count(*) INTO session_count FROM public.sessions s JOIN training_fixture_members m ON m.id=s."userId";
 SELECT count(*) INTO attempt_count FROM public.sign_in_attempts s JOIN training_fixture_members m ON lower(m.email)=lower(s.email);
 RAISE NOTICE '256 owned Students; % sessions, % sign-in attempts, % assignments; % assignments require Admin cancellation/release. Fingerprint: %',
  session_count,attempt_count,assignment_count,active_count,fingerprint;
 IF current_setting('oak.fixtures.cleanup_confirmation')='PREVIEW' THEN
  INSERT INTO training_fixture_cleanup_result VALUES('PREVIEW ONLY; nothing deleted',256,session_count,attempt_count,assignment_count,active_count,fingerprint);
  RAISE NOTICE 'Read-only preview. Shared classes/resources/revisions and the audit chain will be retained.'; RETURN;
 END IF;
 IF current_setting('oak.fixtures.cleanup_confirmation')<>fingerprint THEN RAISE EXCEPTION 'Exact reviewed batch fingerprint required'; END IF;
 IF active_count<>0 THEN RAISE EXCEPTION 'Cancel future affected classes through Admin; started classes must finish first. Shared schedules are not deleted'; END IF;
 -- Past fixture assignments and released assignments in cancelled classes qualify.
 -- Keep shared class/revision/operation snapshots; never rewrite the audit chain.
 DELETE FROM public.schedule_recipient_events e USING training_fixture_members m WHERE e."recipientId"=m.id;
 DELETE FROM public.session_assignments a USING training_fixture_members m WHERE a."studentId"=m.id;
 IF to_regclass('public.enrollment_current_package') IS NOT NULL THEN
  DELETE FROM public.enrollment_current_package c USING training_fixture_members m
   WHERE c."enrollmentId"=m.enrollment AND c."userId"=m.id AND c."entitlementId"=m.grant_id AND c."cycleNumber"=0 AND c.version=1;
 END IF;
 DELETE FROM public.package_entitlements g USING training_fixture_members m WHERE g.id=m.grant_id AND g."userId"=m.id;
 DELETE FROM public.student_enrollments e USING training_fixture_members m WHERE e.id=m.enrollment AND e."userId"=m.id;
 DELETE FROM public.enrollment_payments p USING training_fixture_members m WHERE p.id=m.payment AND p."userId"=m.id;
 DELETE FROM public.enrollment_checkouts c USING training_fixture_members m WHERE c.id=m.checkout AND c."userId"=m.id;
 DELETE FROM public.student_profiles p USING training_fixture_members m WHERE p."applicationId"=m.app;
 DELETE FROM public.registration_applications a USING training_fixture_members m WHERE a.id=m.app AND a."userId"=m.id;
 DELETE FROM public.sign_in_attempts s USING training_fixture_members m WHERE lower(s.email)=lower(m.email);
 DELETE FROM public.sessions s USING training_fixture_members m WHERE s."userId"=m.id;
 DELETE FROM public.users u USING training_fixture_members m WHERE u.id=m.id AND u.email=m.email AND u.role='STUDENT';
 DELETE FROM oak_training_fixtures.batches WHERE name='training-demo-v1' AND definition=data;
 INSERT INTO training_fixture_cleanup_result VALUES('Owned fixtures removed; shared history retained',256,session_count,attempt_count,assignment_count,0,fingerprint);
 RAISE NOTICE 'Owned fixtures removed. Shared classes/resources/revisions and audit history preserved. Re-run saved seed SQL for fresh calendar-month validity.';
END $cleanup$;
SELECT * FROM training_fixture_cleanup_result;
COMMIT;
