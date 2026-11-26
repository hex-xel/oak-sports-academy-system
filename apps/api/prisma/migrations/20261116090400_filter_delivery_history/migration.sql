BEGIN;
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_admin_delivery_history(
  p_before timestamptz, p_id uuid, p_kind text, p_limit integer, p_filter_kind text, p_filter_state text
) RETURNS TABLE(id uuid, "sourceId" uuid, kind text, state text, "createdAt" timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF NOT EXISTS (SELECT FROM public.users u WHERE u.id = public.oak_current_user_id()
    AND u.role = 'ADMIN' AND u.status = 'ACTIVE') THEN
    RAISE EXCEPTION 'Admin required' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'Invalid page size' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT list.id, list.source_id, list.kind, list.state, list.created_at
  FROM (
    SELECT d.id, d."applicationId" AS source_id, d.kind::text, d.state::text, d."createdAt" AS created_at
    FROM public.email_deliveries d WHERE d.kind IN ('TRIAL', 'RESULT')
    UNION ALL
    SELECT d.id, o."paymentId", 'PAYMENT', d.state::text, d."createdAt"
    FROM public.payment_outcome_deliveries d JOIN public.payment_outcomes o ON o.id = d."outcomeId"
  ) list
  WHERE (p_before IS NULL OR (list.created_at, list.id, list.kind) < (p_before, p_id, p_kind)) AND (p_filter_kind IS NULL OR list.kind = p_filter_kind) AND (p_filter_state IS NULL OR list.state = p_filter_state)
  ORDER BY list.created_at DESC, list.id DESC, list.kind DESC
  LIMIT p_limit + 1;
END
$fn$;
REVOKE ALL ON FUNCTION public.oak_admin_delivery_history(timestamptz, uuid, text, integer, text, text) FROM PUBLIC; GRANT EXECUTE ON FUNCTION public.oak_admin_delivery_history(timestamptz, uuid, text, integer, text, text) TO oak_runtime; RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
