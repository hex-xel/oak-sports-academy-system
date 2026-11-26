BEGIN;
CREATE TABLE public.student_password_recovery (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  code_digest text NOT NULL,
  proof_digest text,
  attempts integer NOT NULL DEFAULT 0,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);
ALTER TABLE public.student_password_recovery ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.student_password_recovery FROM PUBLIC, anon, authenticated, service_role, oak_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.student_password_recovery TO oak_auth_owner;
CREATE POLICY student_recovery_auth_owner ON public.student_password_recovery
  TO oak_auth_owner USING (true) WITH CHECK (true);
GRANT UPDATE ("passwordHash") ON public.users TO oak_auth_owner;
GRANT CREATE ON SCHEMA public TO oak_auth_owner;

CREATE FUNCTION public.oak_student_recovery_issue(p_email text, p_digest text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH issued AS (
    INSERT INTO public.student_password_recovery (user_id, code_digest, issued_at, expires_at)
    SELECT id, p_digest, now(), now() + interval '10 minutes' FROM public.users
    WHERE email = p_email AND role = 'STUDENT' AND status = 'ACTIVE' AND "emailVerifiedAt" IS NOT NULL
    ON CONFLICT (user_id) DO UPDATE SET code_digest = excluded.code_digest, proof_digest = NULL,
      issued_at = excluded.issued_at, expires_at = excluded.expires_at, attempts = 0
    WHERE student_password_recovery.issued_at <= now() - interval '30 seconds'
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM issued);
$$;

CREATE FUNCTION public.oak_student_recovery_verify(p_email text, p_digest text, p_proof text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH verified AS (
    UPDATE public.student_password_recovery r
    SET attempts = r.attempts + 1,
        proof_digest = CASE WHEN r.code_digest = p_digest THEN p_proof END
    FROM public.users u WHERE u.id = r.user_id AND u.email = p_email
      AND u.role = 'STUDENT' AND u.status = 'ACTIVE' AND u."emailVerifiedAt" IS NOT NULL
      AND r.proof_digest IS NULL AND r.expires_at > now() AND r.attempts < 5
    RETURNING r.proof_digest
  )
  SELECT EXISTS (SELECT 1 FROM verified WHERE proof_digest = p_proof);
$$;

CREATE FUNCTION public.oak_student_recovery_finish(p_email text, p_proof text, p_password_hash text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE account_id uuid;
BEGIN
  SELECT id INTO account_id FROM public.users WHERE email = p_email AND role = 'STUDENT'
    AND status = 'ACTIVE' AND "emailVerifiedAt" IS NOT NULL FOR UPDATE;
  IF account_id IS NULL THEN RETURN false; END IF;
  DELETE FROM public.student_password_recovery WHERE user_id = account_id
    AND proof_digest = p_proof AND expires_at > now();
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.users SET "passwordHash" = p_password_hash, "updatedAt" = now() WHERE id = account_id;
  UPDATE public.sessions SET "revokedAt" = now() WHERE "userId" = account_id AND "revokedAt" IS NULL;
  RETURN true;
END;
$$;

ALTER FUNCTION public.oak_student_recovery_issue(text,text) OWNER TO oak_auth_owner;
ALTER FUNCTION public.oak_student_recovery_verify(text,text,text) OWNER TO oak_auth_owner;
ALTER FUNCTION public.oak_student_recovery_finish(text,text,text) OWNER TO oak_auth_owner;
REVOKE ALL ON FUNCTION public.oak_student_recovery_issue(text,text),
 public.oak_student_recovery_verify(text,text,text), public.oak_student_recovery_finish(text,text,text)
 FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.oak_student_recovery_issue(text,text),
 public.oak_student_recovery_verify(text,text,text), public.oak_student_recovery_finish(text,text,text)
 TO oak_runtime;
REVOKE CREATE ON SCHEMA public FROM oak_auth_owner;
COMMIT;
