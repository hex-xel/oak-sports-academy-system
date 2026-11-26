-- Development checkpoint reported unintended platform execution of the trial change RPC.
-- Keep authorization through oak_runtime; do not alter the reviewed function body or history.
BEGIN;
REVOKE ALL ON FUNCTION public.oak_trial_slot_change(uuid,uuid,integer,timestamptz,timestamptz,integer,boolean,text,boolean) FROM PUBLIC;
DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_trial_slot_change(uuid,uuid,integer,timestamptz,timestamptz,integer,boolean,text,boolean) FROM %I',platform_role);
  END LOOP;
END;
$acl$;
GRANT EXECUTE ON FUNCTION public.oak_trial_slot_change(uuid,uuid,integer,timestamptz,timestamptz,integer,boolean,text,boolean) TO oak_runtime;
COMMIT;
