-- Allow oak_registration_owner to SELECT trial_assessments under RLS
CREATE POLICY registration_trial_owner_select ON public.trial_assessments FOR SELECT TO oak_registration_owner USING (true);
