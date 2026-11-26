-- T018 foundation: preserve unclassified historical sessions; do not infer past modules.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
ALTER TABLE public.group_training_sessions ADD COLUMN module SMALLINT;
ALTER TABLE public.group_training_sessions ADD CONSTRAINT scheduling_module_identity CHECK(
 module IS NULL OR (module IN(1,2) AND "classType"='GROUP' AND "studentType"='NEW_WHITE_BELT'));
GRANT CREATE ON SCHEMA public TO oak_scheduling_owner;
SET LOCAL ROLE oak_scheduling_owner;
CREATE FUNCTION public.oak_schedule_module_candidate(p_student UUID,p_start TIMESTAMPTZ,p_end TIMESTAMPTZ,
 p_band UUID,p_type public."RegistrationStudentType",p_program TEXT,p_session UUID,p_now TIMESTAMPTZ,p_module INTEGER)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF p_module IS NULL OR p_module NOT IN(1,2) OR p_type IS DISTINCT FROM 'NEW_WHITE_BELT'::public."RegistrationStudentType"
   OR public.oak_schedule_paid_module(p_student) IS DISTINCT FROM p_module THEN
  RETURN jsonb_build_object('eligible',false,'reason','TRAINING_TYPE');
 END IF;
 RETURN public.oak_schedule_typed_candidate(p_student,p_start,p_end,p_band,p_type,p_program,p_session,p_now,'GROUP');
END $fn$;
REVOKE ALL ON FUNCTION public.oak_schedule_module_candidate(UUID,TIMESTAMPTZ,TIMESTAMPTZ,UUID,public."RegistrationStudentType",TEXT,UUID,TIMESTAMPTZ,INTEGER) FROM PUBLIC,oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_scheduling_owner;
COMMIT;
