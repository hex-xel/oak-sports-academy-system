-- T010: explicit assessed progress, private history, actor-bound operations; no activation.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT CREATE ON SCHEMA public TO oak_enrollment_owner;
-- Deferred constraint triggers execute after the API definer returns to the restricted caller.
ALTER FUNCTION public.oak_check_module_sequence() OWNER TO oak_enrollment_owner;
ALTER FUNCTION public.oak_check_module_operation() OWNER TO oak_enrollment_owner;
SET LOCAL ROLE oak_enrollment_owner;
CREATE OR REPLACE FUNCTION public.oak_check_module_sequence() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF EXISTS(SELECT 1 FROM public.module_progress p2 WHERE p2."enrollmentId"=NEW."enrollmentId" AND p2.module=2 AND p2.state='COMPLETED'
  AND NOT EXISTS(SELECT 1 FROM public.module_progress p1 WHERE p1."enrollmentId"=p2."enrollmentId" AND p1."userId"=p2."userId" AND p1.module=1 AND p1.state='COMPLETED')) THEN
  RAISE EXCEPTION 'Invalid assessed module sequence' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $fn$;
CREATE OR REPLACE FUNCTION public.oak_check_module_operation() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.module_progress_revisions WHERE "operationId"=NEW."operationId") THEN
  RAISE EXCEPTION 'Module operation missing revision' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $fn$;

CREATE FUNCTION public.oak_module_dependencies(p_enrollment UUID,p_student UUID,p_module INTEGER) RETURNS JSONB
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT jsonb_build_object('blocked',
  (p_module=1 AND EXISTS(SELECT 1 FROM public.module_progress m WHERE m."enrollmentId"=p_enrollment AND m."userId"=p_student AND m.module=2 AND m.state='COMPLETED'))
  OR EXISTS(SELECT 1 FROM public.renewal_checkout_context q JOIN public.enrollment_payments pay ON pay."checkoutId"=q."checkoutId" AND pay."userId"=q."userId"
   WHERE q."enrollmentId"=p_enrollment AND q."userId"=p_student AND p_module=1 AND q.module=2 AND pay.status IN('PENDING','CONFIRMED')))
$fn$;

CREATE FUNCTION public.oak_module_summary(p_student UUID) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE e public.student_enrollments; m public.module_progress; n INTEGER; paid BOOLEAN; first_complete BOOLEAN; modules JSONB:='[]'; deps JSONB;
BEGIN
 SELECT x.* INTO e FROM public.student_enrollments x JOIN public.registration_applications a ON a.id=x."applicationId" AND a."userId"=x."userId"
 JOIN public.enrollment_payments pay ON pay.id=x."paymentId" AND pay."userId"=x."userId" AND pay.status='CONFIRMED'
 WHERE x."userId"=p_student AND a."studentType"='NEW_WHITE_BELT' AND a.stage='SUBMITTED' AND a.status IN('APPROVED','ENROLLED');
 IF e.id IS NULL THEN RETURN NULL; END IF;
 first_complete:=EXISTS(SELECT 1 FROM public.module_progress WHERE "enrollmentId"=e.id AND module=1 AND state='COMPLETED');
 FOR n IN 1..2 LOOP
  SELECT * INTO m FROM public.module_progress WHERE "enrollmentId"=e.id AND "userId"=p_student AND module=n;
  paid:=EXISTS(SELECT 1 FROM public.enrollment_payments pay JOIN public.enrollment_checkouts c ON c.id=pay."checkoutId" AND c."userId"=pay."userId"
   WHERE pay."userId"=p_student AND pay.status='CONFIRMED' AND pay."decidedAt"<=clock_timestamp() AND c."applicationId"=e."applicationId" AND c."studentType"='NEW_WHITE_BELT'
    AND ((n=1 AND c."offerCode" IN('MODULE_1_GROUP','MODULE_1_GROUP_RENEWAL')) OR (n=2 AND c."offerCode"='MODULE_2_GROUP_RENEWAL')));
  deps:=public.oak_module_dependencies(e.id,p_student,n);
  modules:=modules||jsonb_build_array(jsonb_build_object('module',n,'version',coalesce(m.version,1),'state',CASE WHEN m.state='COMPLETED' THEN 'Completed' ELSE 'InProgress' END,
   'completedAt',CASE WHEN m."completedAt" IS NULL THEN NULL ELSE to_char(m."completedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
   'hasPaidTraining',paid,'canComplete',paid AND coalesce(m.state,'IN_PROGRESS')='IN_PROGRESS' AND (n=1 OR first_complete),
   'canReverse',coalesce(m.state='COMPLETED',false) AND NOT (deps->>'blocked')::boolean));
 END LOOP;
 RETURN jsonb_build_object('studentId',p_student,'enrollmentId',e.id,'retrievedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'modules',modules);
END $fn$;

CREATE FUNCTION public.oak_module_audit(p_student UUID,p_revision UUID,p_action TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); head TEXT; saved TIMESTAMPTZ(3); payload TEXT; digest TEXT;
BEGIN
 IF actor IS NULL OR p_action NOT IN('MODULE_COMPLETED','MODULE_COMPLETION_REVERSED') THEN RAISE EXCEPTION 'Invalid module audit' USING ERRCODE='22023'; END IF;
 payload:=encode(sha256(convert_to(jsonb_build_object('revisionId',p_revision)::text,'UTF8')),'hex');
 head:=public.oak_audit_head(); saved:=clock_timestamp();
 digest:=encode(sha256(convert_to(head||to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')||actor::text||p_action||'ModuleProgress'||p_student::text||payload,'UTF8')),'hex');
 INSERT INTO public.audit_logs(id,timestamp,"userId",action,"targetEntity","targetId","payloadHash","previousHash","currentHash")
 VALUES(gen_random_uuid(),saved,actor,p_action,'ModuleProgress',p_student::text,payload,head,digest);
END $fn$;

CREATE FUNCTION public.oak_module_change(p_student UUID,p_module INTEGER,p_action TEXT,p_operation UUID,p_version INTEGER,p_note TEXT,p_confirmed BOOLEAN) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); e public.student_enrollments; m public.module_progress; old_op public.module_progress_operations;
 source UUID; revision UUID:=gen_random_uuid(); saved TIMESTAMPTZ(3); digest TEXT; result JSONB; deps JSONB; next_state TEXT;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_student IS NULL OR p_module IS NULL OR p_module NOT IN(1,2) OR p_action IS NULL OR p_action NOT IN('COMPLETE','REVERSE') OR p_operation IS NULL OR p_version IS NULL OR p_version NOT BETWEEN 1 AND 2147483646
  OR p_note IS NULL OR char_length(p_note)>600 OR char_length(btrim(p_note)) NOT BETWEEN 1 AND 300 OR btrim(p_note)~'^[[:space:]]*$' OR p_confirmed IS DISTINCT FROM true THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 p_note:=btrim(p_note);
 digest:=encode(sha256(convert_to(jsonb_build_object('studentId',p_student,'module',p_module,'action',p_action,'version',p_version,'note',p_note,'confirmed',true)::text,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended('renewal-student:'||p_student::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('module-operation:'||p_operation::text,0));
 IF public.oak_current_user_id() IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 SELECT * INTO old_op FROM public.module_progress_operations WHERE "operationId"=p_operation;
 IF old_op."operationId" IS NOT NULL THEN
  IF old_op."actorId"=actor AND old_op."userId"=p_student AND old_op.module=p_module AND old_op.action=p_action AND old_op."requestHash"=digest THEN
   RETURN jsonb_build_object('outcome','OK','receipt',old_op.receipt,'replayed',true);
  END IF;
  RETURN jsonb_build_object('outcome','CONFLICT');
 END IF;
 SELECT x.* INTO e FROM public.student_enrollments x JOIN public.registration_applications a ON a.id=x."applicationId" AND a."userId"=x."userId"
 JOIN public.users u ON u.id=x."userId" AND u.role='STUDENT'
 JOIN public.enrollment_payments pay ON pay.id=x."paymentId" AND pay."userId"=x."userId" AND pay.status='CONFIRMED'
 WHERE x."userId"=p_student AND a."studentType"='NEW_WHITE_BELT' AND a.stage='SUBMITTED' AND a.status IN('APPROVED','ENROLLED');
 IF e.id IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 SELECT * INTO m FROM public.module_progress WHERE "enrollmentId"=e.id AND "userId"=p_student AND module=p_module FOR UPDATE;
 IF coalesce(m.version,1)<>p_version OR (p_action='COMPLETE' AND coalesce(m.state,'IN_PROGRESS')<>'IN_PROGRESS') OR (p_action='REVERSE' AND coalesce(m.state,'IN_PROGRESS')<>'COMPLETED') THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 deps:=public.oak_module_dependencies(e.id,p_student,p_module);
 IF p_action='REVERSE' AND (deps->>'blocked')::boolean THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 IF p_action='COMPLETE' AND p_module=2 AND NOT EXISTS(SELECT 1 FROM public.module_progress WHERE "enrollmentId"=e.id AND "userId"=p_student AND module=1 AND state='COMPLETED') THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 IF p_action='REVERSE' THEN SELECT "sourcePaymentId" INTO source FROM public.module_progress_revisions WHERE id=m."latestRevisionId";
 ELSE
  SELECT pay.id INTO source FROM public.enrollment_payments pay JOIN public.enrollment_checkouts c ON c.id=pay."checkoutId" AND c."userId"=pay."userId"
   WHERE pay."userId"=p_student AND pay.status='CONFIRMED' AND pay."decidedAt"<=clock_timestamp() AND c."applicationId"=e."applicationId" AND c."studentType"='NEW_WHITE_BELT'
   AND ((p_module=1 AND c."offerCode" IN('MODULE_1_GROUP','MODULE_1_GROUP_RENEWAL')) OR (p_module=2 AND c."offerCode"='MODULE_2_GROUP_RENEWAL'))
   ORDER BY pay."decidedAt" DESC,pay.id DESC LIMIT 1;
 END IF;
 IF source IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 saved:=clock_timestamp();
 IF m.id IS NULL THEN
  INSERT INTO public.module_progress(id,"enrollmentId","userId",module,"createdAt","updatedAt") VALUES(gen_random_uuid(),e.id,p_student,p_module,saved,saved) RETURNING * INTO m;
 END IF;
 next_state:=CASE p_action WHEN 'COMPLETE' THEN 'COMPLETED' ELSE 'IN_PROGRESS' END;
 result:=jsonb_build_object('operationId',p_operation,'studentId',p_student,'progressId',m.id,'revisionId',revision,
  'progress',jsonb_build_object('module',p_module,'version',p_version+1,'state',CASE p_action WHEN 'COMPLETE' THEN 'Completed' ELSE 'InProgress' END,
   'completedAt',CASE WHEN p_action='COMPLETE' THEN to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END),
  'recordedAt',to_char(saved AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
 INSERT INTO public.module_progress_operations("operationId","actorId","enrollmentId","userId",module,action,"expectedVersion","requestHash",receipt,"createdAt")
 VALUES(p_operation,actor,e.id,p_student,p_module,p_action,p_version,digest,result,saved);
 UPDATE public.module_progress SET state=next_state,version=p_version+1,"completedAt"=CASE WHEN p_action='COMPLETE' THEN saved ELSE NULL END,"latestRevisionId"=revision,"updatedAt"=saved WHERE id=m.id;
 INSERT INTO public.module_progress_revisions(id,"progressId","enrollmentId","userId",module,version,"oldState","newState","sourcePaymentId","actorId","operationId",action,"expectedVersion",note,"dependencySnapshot","createdAt")
 VALUES(revision,m.id,e.id,p_student,p_module,p_version+1,m.state,next_state,source,actor,p_operation,p_action,p_version,p_note,deps,saved);
 PERFORM public.oak_module_audit(p_student,revision,CASE p_action WHEN 'COMPLETE' THEN 'MODULE_COMPLETED' ELSE 'MODULE_COMPLETION_REVERSED' END);
 RETURN jsonb_build_object('outcome','OK','receipt',result,'replayed',false);
END $fn$;

CREATE FUNCTION public.oak_module_read(p_student UUID,p_cursor UUID,p_limit INTEGER) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); summary JSONB; anchor public.module_progress_revisions; items JSONB; next_id UUID;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 IF p_student IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN RETURN jsonb_build_object('outcome','INVALID'); END IF;
 summary:=public.oak_module_summary(p_student);
 IF summary IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 IF p_cursor IS NOT NULL THEN
  SELECT * INTO anchor FROM public.module_progress_revisions WHERE id=p_cursor AND "userId"=p_student AND "enrollmentId"=(summary->>'enrollmentId')::uuid;
  IF anchor.id IS NULL THEN RETURN jsonb_build_object('outcome','CONFLICT'); END IF;
 END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',r.id,'operationId',r."operationId",'module',r.module,'version',r.version,'action',r.action,'note',r.note,
  'recordedAt',to_char(r."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY r."createdAt" DESC,r.id DESC),'[]'::jsonb) INTO items
 FROM (SELECT * FROM public.module_progress_revisions WHERE "userId"=p_student AND "enrollmentId"=(summary->>'enrollmentId')::uuid
  AND (p_cursor IS NULL OR ("createdAt",id)<(anchor."createdAt",anchor.id)) ORDER BY "createdAt" DESC,id DESC LIMIT p_limit+1) r;
 IF jsonb_array_length(items)>p_limit THEN next_id:=(items->(p_limit-1)->>'id')::uuid; items:=items-p_limit; END IF;
 RETURN jsonb_build_object('outcome','OK','payload',summary||jsonb_build_object('history',items,'cursor',next_id));
END $fn$;

CREATE FUNCTION public.oak_module_operation(p_operation UUID) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE actor UUID:=public.oak_current_user_id(); result JSONB;
BEGIN
 IF actor IS NULL THEN RAISE EXCEPTION 'Session required' USING ERRCODE='28000'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=actor AND role='ADMIN') THEN RAISE EXCEPTION 'Admin required' USING ERRCODE='42501'; END IF;
 SELECT receipt INTO result FROM public.module_progress_operations WHERE "operationId"=p_operation AND "actorId"=actor;
 RETURN result;
END $fn$;

REVOKE ALL ON FUNCTION public.oak_module_dependencies(UUID,UUID,INTEGER),public.oak_module_summary(UUID),public.oak_module_audit(UUID,UUID,TEXT),
 public.oak_module_change(UUID,INTEGER,TEXT,UUID,INTEGER,TEXT,BOOLEAN),public.oak_module_read(UUID,UUID,INTEGER),public.oak_module_operation(UUID),
 public.oak_check_module_sequence(),public.oak_check_module_operation() FROM PUBLIC,oak_runtime;
DO $acl$ DECLARE r TEXT; BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON FUNCTION public.oak_module_dependencies(UUID,UUID,INTEGER),public.oak_module_summary(UUID),public.oak_module_audit(UUID,UUID,TEXT),public.oak_module_change(UUID,INTEGER,TEXT,UUID,INTEGER,TEXT,BOOLEAN),public.oak_module_read(UUID,UUID,INTEGER),public.oak_module_operation(UUID),public.oak_check_module_sequence(),public.oak_check_module_operation() FROM %I',r); END IF;
 END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION public.oak_module_change(UUID,INTEGER,TEXT,UUID,INTEGER,TEXT,BOOLEAN),public.oak_module_read(UUID,UUID,INTEGER),public.oak_module_operation(UUID) TO oak_runtime;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM oak_enrollment_owner;
COMMIT;
