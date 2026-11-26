-- T017 catalog foundation only. No offer is seeded/enabled and checkout remains closed to Elite.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
ALTER TABLE public.training_offers DROP CONSTRAINT offer_group_purpose;
ALTER TABLE public.training_offers DROP CONSTRAINT "training_offers_classMinutes_check";
ALTER TABLE public.training_offers ADD CONSTRAINT offer_group_purpose CHECK(
 (purpose='FIRST' AND (
  (code='MODULE_1_GROUP' AND "studentType"='NEW_WHITE_BELT' AND "includesUniform") OR
  (code IN('EXPERIENCED_GROUP_UNIFORM','EXPERIENCED_ELITE_UNIFORM') AND "studentType"='EXPERIENCED' AND "includesUniform") OR
  (code IN('EXPERIENCED_GROUP_NO_UNIFORM','EXPERIENCED_ELITE_NO_UNIFORM') AND "studentType"='EXPERIENCED' AND NOT "includesUniform"))) OR
 (purpose='RENEWAL' AND NOT "includesUniform" AND (
  (code IN('MODULE_1_GROUP_RENEWAL','MODULE_2_GROUP_RENEWAL') AND "studentType"='NEW_WHITE_BELT') OR
  (code IN('EXPERIENCED_GROUP_RENEWAL','EXPERIENCED_ELITE_RENEWAL') AND "studentType"='EXPERIENCED')))),
 ADD CONSTRAINT training_offer_duration_by_kind CHECK(
  (code IN('EXPERIENCED_ELITE_UNIFORM','EXPERIENCED_ELITE_NO_UNIFORM','EXPERIENCED_ELITE_RENEWAL') AND "classMinutes"=60) OR
  (code NOT IN('EXPERIENCED_ELITE_UNIFORM','EXPERIENCED_ELITE_NO_UNIFORM','EXPERIENCED_ELITE_RENEWAL') AND "classMinutes"=90)),
 -- This gate is removed only with complete checkout/payment/projection support in a later forward migration.
 ADD CONSTRAINT elite_offer_rollout_closed CHECK(
  code NOT IN('EXPERIENCED_ELITE_UNIFORM','EXPERIENCED_ELITE_NO_UNIFORM','EXPERIENCED_ELITE_RENEWAL') OR NOT enabled);
COMMIT;
