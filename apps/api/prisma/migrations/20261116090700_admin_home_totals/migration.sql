BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
GRANT CREATE ON SCHEMA public TO oak_attendance_owner;
SET LOCAL ROLE oak_attendance_owner;

CREATE FUNCTION public.oak_admin_home_attendance_totals(p_now timestamptz)
RETURNS TABLE ("pendingAbsences" integer, "todaySessions" integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE
  actor uuid := public.oak_current_user_id();
  today date := (p_now AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN
    RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501';
  END IF;

  RETURN QUERY SELECT
    (SELECT count(*)::integer
     FROM public.absence_requests r
     JOIN public.attendance_records a ON a.id=r."attendanceId"
     WHERE r.state='PENDING' AND r."supersededAt" IS NULL
       AND a.mark='ABSENT' AND a."absenceEpisodeId"=r."episodeId"
       AND NOT EXISTS (
         SELECT 1 FROM public.absence_requests newer
         WHERE newer."attendanceId"=r."attendanceId"
           AND newer."episodeId"=r."episodeId" AND newer.version>r.version
       )),
    (SELECT count(*)::integer FROM public.group_training_sessions s
     WHERE s.state='PUBLISHED' AND s."publishedAt" IS NOT NULL
       AND s."startsAt">=(today::timestamp AT TIME ZONE 'Asia/Manila')
       AND s."startsAt"<((today+1)::timestamp AT TIME ZONE 'Asia/Manila'));
END
$fn$;

REVOKE ALL ON FUNCTION public.oak_admin_home_attendance_totals(timestamptz) FROM PUBLIC;
DO $acl$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.oak_admin_home_attendance_totals(timestamptz) FROM %I', role_name);
    END IF;
  END LOOP;
END
$acl$;
GRANT EXECUTE ON FUNCTION public.oak_admin_home_attendance_totals(timestamptz) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_attendance_owner;
COMMIT;
