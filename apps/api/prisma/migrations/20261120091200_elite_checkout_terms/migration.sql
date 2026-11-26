-- Preserve old checkout snapshots; prepare Elite terms without removing the catalog rollout gate.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
ALTER TABLE public.enrollment_checkouts DROP CONSTRAINT "enrollment_checkouts_classMinutes_check";
ALTER TABLE public.enrollment_checkouts ADD CONSTRAINT checkout_duration_by_kind CHECK(
 ("offerCode" IN('EXPERIENCED_ELITE_UNIFORM','EXPERIENCED_ELITE_NO_UNIFORM','EXPERIENCED_ELITE_RENEWAL') AND "studentType"='EXPERIENCED' AND "classMinutes"=60) OR
 ("offerCode" NOT IN('EXPERIENCED_ELITE_UNIFORM','EXPERIENCED_ELITE_NO_UNIFORM','EXPERIENCED_ELITE_RENEWAL') AND "classMinutes"=90));
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE OR REPLACE FUNCTION public.oak_enrollment_checkout(p_operation UUID,p_offer UUID,p_version INTEGER,
 p_frequency INTEGER,p_availability TEXT,p_program TEXT,p_destination JSONB)
RETURNS TABLE(outcome TEXT,"recordId" UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE app public.registration_applications; offer public.training_offers; existing public.enrollment_checkouts;
 digest TEXT; created UUID:=gen_random_uuid();
BEGIN
 app:=public.oak_enrollment_student(false);
 IF p_operation IS NULL OR p_offer IS NULL OR p_version IS NULL OR p_version<1 OR p_frequency IS NULL
  OR p_frequency NOT IN(2,3) OR p_availability IS NULL OR p_availability NOT IN('weekday','weekend') THEN
  RETURN QUERY SELECT 'INVALID'::text,NULL::uuid; RETURN;
 END IF;
 digest:=encode(sha256(convert_to(jsonb_build_object('offer',p_offer,'version',p_version,'frequency',p_frequency,
  'availability',p_availability,'program',p_program)::text,'UTF8')),'hex');
 SELECT * INTO existing FROM public.enrollment_checkouts WHERE "operationId"=p_operation;
 IF existing.id IS NOT NULL THEN
  IF existing.purpose='FIRST' AND existing."userId"=app."userId" AND existing."payloadHash"=digest THEN
   RETURN QUERY SELECT 'OK'::text,existing.id;
  ELSE RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; END IF;
  RETURN;
 END IF;
 IF current_setting('oak.enrollment_cutoff', true) = 'on'
  AND app.status = 'APPROVED' AND app."approvedAt" IS NOT NULL
  AND clock_timestamp()::timestamptz(3) > app."approvedAt" + interval '168 hours' THEN
  RETURN QUERY SELECT 'DEADLINE'::text,NULL::uuid; RETURN;
 END IF;
 IF app.status<>'APPROVED' OR EXISTS(SELECT 1 FROM public.student_enrollments WHERE "userId"=app."userId")
  OR EXISTS(SELECT 1 FROM public.enrollment_payments WHERE "userId"=app."userId" AND status='PENDING') THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 SELECT * INTO offer FROM public.training_offers WHERE id=p_offer FOR SHARE;
 IF offer.id IS NULL OR offer.purpose<>'FIRST' OR NOT offer.enabled OR offer.version<>p_version OR offer."studentType"<>app."studentType"
  OR (app."studentType"='NEW_WHITE_BELT' AND p_program IS NOT NULL)
  OR (app."studentType"='EXPERIENCED' AND (p_program IS NULL OR p_program NOT IN('kyorugi','poomsae','mixed'))) THEN
  RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END IF;
 BEGIN
  INSERT INTO public.enrollment_checkouts(id,"userId","applicationId","offerId","offerVersion","offerCode","studentType",
   "amountDueCentavos","includesUniform","paidSessions","bonusSessions","classMinutes",frequency,availability,program,
   "destinationSnapshot","operationId","payloadHash")
  VALUES(created,app."userId",app.id,offer.id,offer.version,offer.code,offer."studentType",offer."amountDueCentavos",
   offer."includesUniform",offer."paidSessions",offer."bonusSessions",offer."classMinutes",p_frequency,p_availability,p_program,p_destination,p_operation,digest);
 EXCEPTION WHEN unique_violation THEN RETURN QUERY SELECT 'CONFLICT'::text,NULL::uuid; RETURN;
 END;
 PERFORM public.oak_enrollment_audit('ENROLLMENT_CHECKOUT_CREATED',created,
  encode(sha256(convert_to(jsonb_build_object('operationId',p_operation,'offerVersion',p_version)::text,'UTF8')),'hex'));
 RETURN QUERY SELECT 'OK'::text,created;
END $fn$;


RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;

