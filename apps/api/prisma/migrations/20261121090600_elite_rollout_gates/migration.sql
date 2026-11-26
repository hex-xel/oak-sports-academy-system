-- T017: open the implemented private paths without changing configured offers or fees.
-- Default catalog provisioning is separate; no accounts or historical terms are changed.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
ALTER TABLE public.training_offers DROP CONSTRAINT elite_offer_rollout_closed;
ALTER TABLE public.group_training_sessions DROP CONSTRAINT elite_schedule_rollout_closed;
COMMIT;
