BEGIN;
SET LOCAL lock_timeout = '5s';

-- Cleanup is limited to automatically retired drafts. The grace period is
-- longer than the bounded Storage upload request.
CREATE POLICY registration_retired_document_delete ON public.registration_documents
  FOR DELETE TO oak_registration_owner USING (
    state IN ('PENDING', 'READY') AND EXISTS (
      SELECT 1 FROM public.registration_applications a JOIN public.users u ON u.id = a."userId"
      WHERE a.id = "applicationId" AND a.stage = 'DRAFT' AND u.role = 'STUDENT'
        AND u.status = 'SUSPENDED' AND u.email = 'expired-draft-' || u.id::text || '@example.invalid'
        AND u."updatedAt" <= (clock_timestamp() AT TIME ZONE 'UTC') - interval '2 minutes'
    )
  );
GRANT DELETE ON public.registration_documents TO oak_registration_owner;
GRANT SELECT ("updatedAt") ON public.users TO oak_registration_owner;
GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;

CREATE FUNCTION public.oak_retired_registration_documents()
RETURNS TABLE (id uuid, "objectKey" text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT d.id, d."objectKey"::text FROM public.registration_documents d
  JOIN public.registration_applications a ON a.id = d."applicationId"
  JOIN public.users u ON u.id = a."userId"
  WHERE d.state IN ('PENDING', 'READY') AND a.stage = 'DRAFT' AND u.role = 'STUDENT'
    AND u.status = 'SUSPENDED' AND u.email = 'expired-draft-' || u.id::text || '@example.invalid'
    AND u."updatedAt" <= (statement_timestamp() AT TIME ZONE 'UTC') - interval '2 minutes'
  ORDER BY d."createdAt", d.id LIMIT 20
$fn$;

CREATE FUNCTION public.oak_finish_retired_registration_document(p_id uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DELETE FROM public.registration_documents d WHERE d.id = p_id
$fn$;

REVOKE ALL ON FUNCTION public.oak_retired_registration_documents(),
  public.oak_finish_retired_registration_document(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_retired_registration_documents(),
  public.oak_finish_retired_registration_document(uuid) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;

DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_retired_registration_documents(), public.oak_finish_retired_registration_document(uuid) FROM %I', platform_role);
  END LOOP;
END
$acl$;
COMMIT;
