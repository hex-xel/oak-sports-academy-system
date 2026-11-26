import type { PrismaClient } from "@prisma/client";

/**
 * Verify fixed receipt staging/claim functions' owner/search path/effective ACLs without mutation.
 * @param client Trusted checkpoint/test client. @param runtimeRole Fixed restricted application login.
 * @returns Nothing when the reviewed boundary matches. @throws Static safe error on missing/unsafe metadata.
 */
export async function checkPaymentReceiptSecurity(client: PrismaClient, runtimeRole: "oak_api" | "oak_api_test"): Promise<void> {
  const rows = await client.$queryRaw<Array<{ safe: boolean }>>`SELECT
    p.prosecdef AND pg_get_userbyid(p.proowner)='oak_enrollment_owner'
    AND coalesce('search_path=pg_catalog, pg_temp'=ANY(p.proconfig),false)
    AND has_function_privilege(${runtimeRole}::name,p.oid,'EXECUTE')
    AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
    AND NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role') AND has_function_privilege(r.oid,p.oid,'EXECUTE')) AS safe
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN('oak_payment_receipt_stage','oak_enrollment_submit_with_receipt')`;
  if (rows.length !== 2 || rows.some(row => !row.safe)) throw new Error("Payment receipt security checkpoint failed.");
}
