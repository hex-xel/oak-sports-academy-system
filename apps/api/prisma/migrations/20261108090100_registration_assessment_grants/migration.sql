-- Grant oak_registration_owner execute privilege on oak_current_user_id
-- Required for security definer assessment functions verifying admin caller identity
GRANT EXECUTE ON FUNCTION public.oak_current_user_id() TO oak_registration_owner;
