import { redirect } from "next/navigation";

/**
 * Route alias: /admin redirects to the root admin dashboard at /.
 */
export default function AdminRedirectPage(): never {
  redirect("/");
}
