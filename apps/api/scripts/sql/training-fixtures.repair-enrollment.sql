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
