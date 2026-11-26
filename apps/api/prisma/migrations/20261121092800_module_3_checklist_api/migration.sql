-- SQL authorization remains independent of the HTTP role guard.
BEGIN;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s';
GRANT EXECUTE ON FUNCTION public.oak_module_3_checklist_record(uuid,uuid,integer,uuid,integer,text,text[],text,text,boolean) TO oak_runtime;
COMMIT;
