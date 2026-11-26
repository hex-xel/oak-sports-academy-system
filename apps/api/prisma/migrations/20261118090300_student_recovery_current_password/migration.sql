BEGIN;
GRANT CREATE ON SCHEMA public TO oak_auth_owner;

-- Lock the same account row as login and reset before comparing the current hash.
CREATE FUNCTION public.oak_student_recovery_current_hash(p_email text, p_proof text)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT u."passwordHash"
  FROM public.users u
  JOIN public.student_password_recovery r ON r.user_id = u.id
  WHERE u.email = p_email AND u.role = 'STUDENT' AND u.status = 'ACTIVE'
    AND u."emailVerifiedAt" IS NOT NULL AND r.proof_digest = p_proof
    AND r.expires_at > now()
  FOR UPDATE OF u;
$$;

ALTER FUNCTION public.oak_student_recovery_current_hash(text,text) OWNER TO oak_auth_owner;
REVOKE ALL ON FUNCTION public.oak_student_recovery_current_hash(text,text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.oak_student_recovery_current_hash(text,text) TO oak_runtime;
REVOKE CREATE ON SCHEMA public FROM oak_auth_owner;
COMMIT;
