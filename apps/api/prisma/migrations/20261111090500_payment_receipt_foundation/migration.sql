-- Receipt metadata only. Upload/claim enforcement is deliberately a later reviewed step.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
CREATE TYPE public."PaymentReceiptState" AS ENUM ('PENDING','READY','FAILED');
CREATE TABLE public.payment_receipts (
 id UUID PRIMARY KEY,
 "operationId" UUID NOT NULL UNIQUE,
 "userId" UUID NOT NULL,
 "checkoutId" UUID NOT NULL,
 "amountDueCentavos" INTEGER NOT NULL CHECK("amountDueCentavos">0),
 "paymentId" UUID UNIQUE,
 "objectKey" TEXT NOT NULL UNIQUE,
 "mimeType" VARCHAR(10) NOT NULL CHECK("mimeType" IN('image/png','image/jpeg')),
 "byteSize" INTEGER NOT NULL CHECK("byteSize" BETWEEN 5120 AND 5242880),
 checksum CHAR(64) NOT NULL CHECK(checksum~'^[0-9a-f]{64}$'),
 width INTEGER NOT NULL CHECK(width BETWEEN 400 AND 8192),
 height INTEGER NOT NULL CHECK(height BETWEEN 400 AND 8192),
 state public."PaymentReceiptState" NOT NULL DEFAULT 'PENDING',
 "cleanupPending" BOOLEAN NOT NULL DEFAULT false,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
 "readyAt" TIMESTAMPTZ(3),
 CONSTRAINT "payment_receipts_paymentId_userId_key" UNIQUE("paymentId","userId"),
 CONSTRAINT payment_receipt_pixels CHECK(width::bigint*height<=16000000),
 CONSTRAINT payment_receipt_checkout FOREIGN KEY("checkoutId","userId","amountDueCentavos")
  REFERENCES public.enrollment_checkouts(id,"userId","amountDueCentavos") ON DELETE RESTRICT,
 CONSTRAINT payment_receipt_payment FOREIGN KEY("paymentId","userId")
  REFERENCES public.enrollment_payments(id,"userId") ON DELETE RESTRICT,
 CONSTRAINT payment_receipt_key CHECK("objectKey"="userId"::text||'/'||id::text||CASE WHEN "mimeType"='image/png' THEN '.png' ELSE '.jpg' END),
 CONSTRAINT payment_receipt_state CHECK(
  (state='READY' AND "readyAt" IS NOT NULL AND NOT "cleanupPending") OR
  (state='PENDING' AND "readyAt" IS NULL AND "paymentId" IS NULL AND NOT "cleanupPending") OR
  (state='FAILED' AND "readyAt" IS NULL AND "paymentId" IS NULL)),
 CONSTRAINT payment_receipt_times CHECK(isfinite("createdAt") AND ("readyAt" IS NULL OR (isfinite("readyAt") AND "readyAt">="createdAt")))
);
CREATE INDEX payment_receipts_user_created_idx ON public.payment_receipts("userId","createdAt",id);
CREATE INDEX payment_receipts_checkout_idx ON public.payment_receipts("checkoutId");
CREATE FUNCTION public.oak_guard_payment_receipt() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF TG_OP='UPDATE' AND (ROW(NEW.id,NEW."operationId",NEW."userId",NEW."checkoutId",NEW."amountDueCentavos",NEW."objectKey",NEW."mimeType",NEW."byteSize",NEW.checksum,NEW.width,NEW.height,NEW."createdAt")
  IS DISTINCT FROM ROW(OLD.id,OLD."operationId",OLD."userId",OLD."checkoutId",OLD."amountDueCentavos",OLD."objectKey",OLD."mimeType",OLD."byteSize",OLD.checksum,OLD.width,OLD.height,OLD."createdAt")
  OR (OLD.state<>'PENDING' AND NEW.state<>OLD.state)
  OR (OLD."readyAt" IS NOT NULL AND NEW."readyAt" IS DISTINCT FROM OLD."readyAt")
  OR (OLD."paymentId" IS NOT NULL AND NEW."paymentId" IS DISTINCT FROM OLD."paymentId")) THEN
  RAISE EXCEPTION 'Receipt evidence is immutable' USING ERRCODE='23514';
 END IF;
 IF NEW."paymentId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.enrollment_payments p WHERE p.id=NEW."paymentId"
  AND p."checkoutId"=NEW."checkoutId" AND p."userId"=NEW."userId" AND p."amountSentCentavos"=NEW."amountDueCentavos") THEN
  RAISE EXCEPTION 'Receipt payment must match checkout' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;
CREATE TRIGGER payment_receipt_guard BEFORE INSERT OR UPDATE ON public.payment_receipts
 FOR EACH ROW EXECUTE FUNCTION public.oak_guard_payment_receipt();
ALTER TABLE public.payment_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payment_receipts FROM PUBLIC,oak_runtime;
GRANT SELECT ON TABLE public.payment_receipts TO oak_runtime;
GRANT SELECT,INSERT,UPDATE ON TABLE public.payment_receipts TO oak_enrollment_owner;
CREATE POLICY receipt_owner_function ON public.payment_receipts FOR ALL TO oak_enrollment_owner USING(true) WITH CHECK(true);
CREATE POLICY receipt_student_read ON public.payment_receipts FOR SELECT TO oak_runtime USING(
 "userId"=(SELECT public.oak_current_user_id()) AND EXISTS(SELECT 1 FROM public.users WHERE id=(SELECT public.oak_current_user_id()) AND role='STUDENT'));
CREATE POLICY receipt_admin_read ON public.payment_receipts FOR SELECT TO oak_runtime USING(public.oak_registration_is_admin());
REVOKE ALL ON FUNCTION public.oak_guard_payment_receipt() FROM PUBLIC,oak_runtime;
DO $secure$ DECLARE principal TEXT; BEGIN
 FOREACH principal IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=principal) THEN
   EXECUTE format('REVOKE ALL ON TABLE public.payment_receipts FROM %I',principal);
   EXECUTE format('REVOKE ALL ON FUNCTION public.oak_guard_payment_receipt() FROM %I',principal);
  END IF;
 END LOOP;
END $secure$;
COMMIT;
