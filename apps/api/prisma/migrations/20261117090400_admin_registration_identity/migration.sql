BEGIN;
SET LOCAL lock_timeout = '5s';

GRANT SELECT ("applicationId", "firstName", "middleName", surname, gender, "dateOfBirth",
  "guardianName", "guardianRelationship", "guardianOccupation", "guardianContact")
  ON public.student_profiles TO oak_registration_owner;
GRANT UPDATE ("firstName", "middleName", surname, gender, "dateOfBirth", "ageAtSubmission")
  ON public.student_profiles TO oak_registration_owner;

CREATE POLICY registration_identity_admin_select ON public.student_profiles
  FOR SELECT TO oak_registration_owner USING (public.oak_registration_is_admin());
CREATE POLICY registration_identity_admin_update ON public.student_profiles
  FOR UPDATE TO oak_registration_owner
  USING (public.oak_registration_is_admin())
  WITH CHECK (public.oak_registration_is_admin());

GRANT CREATE ON SCHEMA public TO oak_registration_owner;
SET LOCAL ROLE oak_registration_owner;
CREATE FUNCTION public.oak_correct_registration_identity(p_id uuid, p_expected jsonb, p_identity jsonb)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  submitted_date date;
  birth_date date := (p_identity->>'dateOfBirth')::date;
  submitted_age integer;
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  IF NOT public.oak_registration_is_admin() THEN
    RAISE EXCEPTION 'Administrator session required' USING ERRCODE = '42501';
  END IF;
  SELECT (a."submittedAt" AT TIME ZONE 'Asia/Manila')::date INTO submitted_date
  FROM public.registration_applications a WHERE a.id = p_id AND a.stage = 'SUBMITTED';
  IF submitted_date IS NULL THEN RETURN 'NOT_FOUND'; END IF;
  IF birth_date IS NULL OR birth_date > submitted_date OR birth_date > today THEN RETURN 'INVALID'; END IF;
  submitted_age := extract(year FROM age(submitted_date, birth_date))::integer;

  IF EXISTS (SELECT 1 FROM public.student_profiles p WHERE p."applicationId" = p_id
      AND jsonb_build_object('firstName', p."firstName", 'middleName', p."middleName",
        'surname', p.surname, 'gender', p.gender, 'dateOfBirth', to_char(p."dateOfBirth", 'YYYY-MM-DD')) = p_identity)
  THEN RETURN 'UNCHANGED'; END IF;
  UPDATE public.student_profiles p
  SET "firstName" = p_identity->>'firstName', "middleName" = p_identity->>'middleName',
    surname = p_identity->>'surname', gender = p_identity->>'gender', "dateOfBirth" = birth_date,
    "ageAtSubmission" = submitted_age
  WHERE p."applicationId" = p_id
    AND jsonb_build_object('firstName', p."firstName", 'middleName', p."middleName",
      'surname', p.surname, 'gender', p.gender, 'dateOfBirth', to_char(p."dateOfBirth", 'YYYY-MM-DD')) = p_expected
    AND (birth_date = p."dateOfBirth" OR (submitted_age >= 18 AND extract(year FROM age(today, birth_date)) >= 18)
      OR (nullif(p."guardianName", '') IS NOT NULL AND nullif(p."guardianOccupation", '') IS NOT NULL
        AND p."guardianRelationship" IN ('parent', 'aunt-uncle', 'sibling', 'other')
        AND p."guardianContact" ~ '^9[0-9]{9}$'));
  IF FOUND THEN RETURN 'UPDATED'; END IF;
  IF EXISTS (SELECT 1 FROM public.student_profiles p WHERE p."applicationId" = p_id
      AND jsonb_build_object('firstName', p."firstName", 'middleName', p."middleName",
        'surname', p.surname, 'gender', p.gender, 'dateOfBirth', to_char(p."dateOfBirth", 'YYYY-MM-DD')) = p_expected)
  THEN RETURN 'INVALID'; END IF;
  RETURN 'CONFLICT';
END;
$fn$;
REVOKE ALL ON FUNCTION public.oak_correct_registration_identity(uuid,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.oak_correct_registration_identity(uuid,jsonb,jsonb) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_registration_owner;

DO $acl$
DECLARE platform_role text;
BEGIN
  FOR platform_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.oak_correct_registration_identity(uuid,jsonb,jsonb) FROM %I', platform_role);
  END LOOP;
END
$acl$;
COMMIT;
