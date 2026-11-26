-- One new synthetic identity with completed Modules 1 and 2. No Module 3 application/booking/result.
DECLARE
 member jsonb; o2 public.training_offers; next_checkout uuid; next_payment uuid; next_grant uuid; asset uuid; op uuid; revision uuid; progress uuid;
 activated timestamptz(3):=saved+interval '40 days'; assessed2 timestamptz(3):=saved+interval '48 days';
 coach public.scheduling_coaches; area public.training_areas; band public.scheduling_age_bands;
 starts timestamptz(3); ends timestamptz(3); appointment uuid:=gen_random_uuid(); application uuid;
 session_hash text:=encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex'); source_snapshot jsonb; ready jsonb; found_slot boolean:=false;
BEGIN
 PERFORM public.oak_create_session(actor,session_hash,NULL,NULL);PERFORM public.oak_set_session_context(session_hash);
 SELECT * INTO o2 FROM public.training_offers WHERE code='MODULE_2_GROUP_RENEWAL' AND enabled;
 IF o2.id IS NULL THEN RAISE EXCEPTION 'Enabled Module 2 renewal offer required'; END IF;
 FOR member IN SELECT value FROM jsonb_array_elements(data->'students') LOOP
  next_checkout:=gen_random_uuid();next_payment:=gen_random_uuid();next_grant:=gen_random_uuid();op:=gen_random_uuid();
  INSERT INTO public.enrollment_checkouts(id,"userId",purpose,"applicationId","offerId","offerVersion","offerCode","studentType","amountDueCentavos","includesUniform","paidSessions","bonusSessions","classMinutes",frequency,availability,program,"destinationSnapshot","operationId","payloadHash")
  SELECT next_checkout,c."userId",'RENEWAL',c."applicationId",o2.id,o2.version,o2.code,c."studentType",o2."amountDueCentavos",false,8,2,90,2,'weekday',NULL,c."destinationSnapshot",op,repeat('c',64) FROM public.enrollment_checkouts c WHERE c.id=(member->>'checkoutId')::uuid;
  INSERT INTO public.renewal_checkout_context("checkoutId","userId","enrollmentId","predecessorId","predecessorCycle","currentPackageVersion","progressVersion",module,"operationId","requestHash")
  VALUES(next_checkout,(member->>'id')::uuid,(member->>'enrollmentId')::uuid,(member->>'entitlementId')::uuid,0,1,2,2,op,repeat('c',64));
  INSERT INTO public.enrollment_payments(id,"userId","checkoutId",purpose,"amountSentCentavos",method,reference,"canonicalReference","operationId","payloadHash")
  VALUES(next_payment,(member->>'id')::uuid,next_checkout,'RENEWAL',o2."amountDueCentavos",'GCASH','SYNTHETIC-M3-'||next_payment,'SYNTHETIC-M3-'||upper(next_payment::text),gen_random_uuid(),repeat('d',64));
  -- Structural synthetic evidence only, no actual receipt bytes or provider document.
  asset:=gen_random_uuid();
  INSERT INTO public.payment_receipts(id,"operationId","userId","checkoutId","amountDueCentavos","paymentId","objectKey","mimeType","byteSize",checksum,width,height,state,"createdAt","readyAt")
  VALUES(asset,gen_random_uuid(),(member->>'id')::uuid,next_checkout,o2."amountDueCentavos",next_payment,(member->>'id')||'/'||asset||'.png','image/png',5120,repeat('e',64),400,400,'READY',activated,activated);
  op:=gen_random_uuid();
  UPDATE public.enrollment_payments SET status='CONFIRMED',version=2,"decisionOperationId"=op,"decisionHash"=repeat('f',64),"decidedBy"=actor,"decidedAt"=activated WHERE id=next_payment;
  INSERT INTO public.package_entitlements(id,"enrollmentId","userId",kind,"cycleNumber","redeemedSessions","totalSessions","startsAt","endsAt")
  VALUES(next_grant,(member->>'enrollmentId')::uuid,(member->>'id')::uuid,'RENEWAL',1,0,10,activated,public.oak_package_month_end(activated));
  INSERT INTO public.renewal_activations(id,"paymentId","checkoutId","userId","enrollmentId","predecessorId","successorId","predecessorCycle","cycleNumber",module,"progressVersion","redeemedSessions","redemptionBatchId","operationId","actorId","requestHash",receipt,"confirmedAt")
  VALUES(gen_random_uuid(),next_payment,next_checkout,(member->>'id')::uuid,(member->>'enrollmentId')::uuid,(member->>'entitlementId')::uuid,next_grant,0,1,2,2,0,gen_random_uuid(),op,actor,repeat('f',64),'{}',activated);
  UPDATE public.enrollment_current_package SET "entitlementId"=next_grant,"cycleNumber"=1,version=2,"updatedAt"=activated WHERE "enrollmentId"=(member->>'enrollmentId')::uuid;
  progress:=gen_random_uuid();op:=gen_random_uuid();revision:=gen_random_uuid();
  INSERT INTO public.module_progress(id,"enrollmentId","userId",module,"createdAt","updatedAt") VALUES(progress,(member->>'enrollmentId')::uuid,(member->>'id')::uuid,2,assessed2,assessed2);
  INSERT INTO public.module_progress_operations("operationId","actorId","enrollmentId","userId",module,action,"expectedVersion","requestHash",receipt,"createdAt") VALUES(op,actor,(member->>'enrollmentId')::uuid,(member->>'id')::uuid,2,'COMPLETE',1,repeat('a',64),'{"syntheticFixture":true}',assessed2);
  UPDATE public.module_progress SET state='COMPLETED',version=2,"completedAt"=assessed2,"latestRevisionId"=revision,"updatedAt"=assessed2 WHERE id=progress;
  INSERT INTO public.module_progress_revisions(id,"progressId","enrollmentId","userId",module,version,"oldState","newState","sourcePaymentId","actorId","operationId",action,"expectedVersion",note,"dependencySnapshot","createdAt")
  VALUES(revision,progress,(member->>'enrollmentId')::uuid,(member->>'id')::uuid,2,2,'IN_PROGRESS','COMPLETED',next_payment,actor,op,'COMPLETE',1,'Synthetic prerequisite completion, not a real academy result.','{}',assessed2);
  INSERT INTO public.initial_white_belt_awards("userId","enrollmentId","paymentId","actorId","awardedAt") VALUES((member->>'id')::uuid,(member->>'enrollmentId')::uuid,(member->>'paymentId')::uuid,actor,saved);

 END LOOP;
 EXECUTE 'SET LOCAL ROLE oak_enrollment_owner';
 FOR member IN SELECT value FROM jsonb_array_elements(data->'students') LOOP
  ready:=public.oak_module_3_read((member->>'id')::uuid);
  IF ready->>'eligible' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Synthetic account prerequisites are incomplete'; END IF;
 END LOOP;
 EXECUTE 'RESET ROLE';
 IF EXISTS(SELECT 1 FROM public.belt_evaluation_applications e JOIN jsonb_array_elements(data->'students') m ON e.student_id=(m->>'id')::uuid) THEN RAISE EXCEPTION 'Module 3 application must remain absent'; END IF;
 IF EXISTS(SELECT 1 FROM public.module_3_evaluations e JOIN jsonb_array_elements(data->'students') m ON e."userId"=(m->>'id')::uuid)
 OR EXISTS(SELECT 1 FROM public.yellow_belt_promotions e JOIN jsonb_array_elements(data->'students') m ON e."userId"=(m->>'id')::uuid) THEN RAISE EXCEPTION 'Evaluation and promotion must remain unrecorded'; END IF;
 SET CONSTRAINTS ALL IMMEDIATE;
 UPDATE public.sessions SET "revokedAt"=clock_timestamp() WHERE "tokenHash"=session_hash;
END;
