-- Private quote evidence only. Regular transition checkout rollout is still closed.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
ALTER TABLE public.module_checklist_choices ADD CONSTRAINT module_choice_transition_identity
 UNIQUE("operationId","attemptId","studentId",version,choice);
CREATE TABLE public.module_regular_quote_sources(
 "checkoutId" uuid PRIMARY KEY,
 "studentId" uuid NOT NULL,
 "attemptId" uuid NOT NULL,
 "choiceOperationId" uuid NOT NULL,
 "choiceVersion" integer NOT NULL CHECK("choiceVersion">0),
 choice text NOT NULL DEFAULT 'proceed' CHECK(choice='proceed'),
 module smallint NOT NULL DEFAULT 3 CHECK(module=3),
 destination text NOT NULL DEFAULT 'REGULAR' CHECK(destination='REGULAR'),
 "createdAt" timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY("checkoutId","studentId") REFERENCES public.renewal_checkout_context("checkoutId","userId") ON DELETE RESTRICT,
 FOREIGN KEY("attemptId","studentId",module) REFERENCES public.module_checklist_attempts(id,"studentId",module) ON DELETE RESTRICT,
 FOREIGN KEY("choiceOperationId","attemptId","studentId","choiceVersion",choice)
  REFERENCES public.module_checklist_choices("operationId","attemptId","studentId",version,choice) ON DELETE RESTRICT
);
ALTER TABLE public.module_regular_quote_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.module_regular_quote_sources FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.module_regular_quote_sources FROM PUBLIC,oak_runtime,oak_enrollment_owner;
GRANT SELECT,INSERT ON public.module_regular_quote_sources TO oak_enrollment_owner;
CREATE POLICY module_regular_quote_internal ON public.module_regular_quote_sources TO oak_enrollment_owner USING(true) WITH CHECK(true);
CREATE TRIGGER module_regular_quote_immutable BEFORE UPDATE OR DELETE ON public.module_regular_quote_sources
 FOR EACH ROW EXECUTE FUNCTION public.oak_guard_module_history();
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE FUNCTION public.oak_module_regular_quote_bind(p_checkout uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor uuid:=public.oak_current_user_id(); target uuid; evidence jsonb; existing public.module_regular_quote_sources;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='STUDENT' AND status='ACTIVE' AND "emailVerifiedAt" IS NOT NULL) THEN
  RAISE EXCEPTION 'Student required' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||actor::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT * INTO existing FROM public.module_regular_quote_sources WHERE "checkoutId"=p_checkout;
 IF FOUND THEN RETURN existing."studentId"=actor; END IF;
 evidence:=public.oak_module_regular_transition_source(actor);
 IF evidence IS NULL THEN RETURN false; END IF;
 SELECT q."userId" INTO target FROM public.renewal_checkout_context q
 JOIN public.enrollment_checkouts c ON c.id=q."checkoutId" AND c."userId"=q."userId"
 JOIN public.enrollment_current_package ptr ON ptr."enrollmentId"=q."enrollmentId" AND ptr."userId"=q."userId"
 WHERE q."checkoutId"=p_checkout AND q."userId"=actor AND q."enrollmentId"=(evidence->>'enrollmentId')::uuid
  AND q.module IS NULL AND c.purpose='RENEWAL' AND c."offerCode"='EXPERIENCED_GROUP_RENEWAL' AND c."studentType"='EXPERIENCED'
  AND ptr."entitlementId"=q."predecessorId" AND ptr.version=q."currentPackageVersion";
 IF target IS NULL THEN RETURN false; END IF;
 INSERT INTO public.module_regular_quote_sources("checkoutId","studentId","attemptId","choiceOperationId","choiceVersion")
 VALUES(p_checkout,actor,(evidence->>'attemptId')::uuid,(evidence->>'choiceOperationId')::uuid,(evidence->>'choiceVersion')::integer);
 RETURN true;
END $fn$;
REVOKE ALL ON FUNCTION public.oak_module_regular_quote_bind(uuid) FROM PUBLIC,oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
DO $acl$ DECLARE principal text; BEGIN
 FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN('anon','authenticated','service_role') LOOP
  EXECUTE format('REVOKE ALL ON public.module_regular_quote_sources FROM %I',principal);
  EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_regular_quote_bind(uuid) FROM %I',principal);
 END LOOP;
END $acl$;
COMMIT;
