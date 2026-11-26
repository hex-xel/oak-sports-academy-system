BEGIN;
GRANT SELECT ON public.trial_slot_operations TO oak_runtime;
CREATE POLICY trial_slot_operation_admin_read ON public.trial_slot_operations FOR SELECT TO oak_runtime
  USING(public.oak_registration_is_admin());
COMMIT;
