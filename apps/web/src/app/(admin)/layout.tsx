import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getAdminSession } from "@/lib/session";
import { AdminSidebar } from "@/components/admin/AdminSidebar";

/**
 * Root Administrator Layout for authenticated operations.
 *
 * Security & Boundary guarantees:
 * - Edge middleware provides fast-path redirect; this layout provides cryptographic session verification.
 * - getAdminSession reads the HttpOnly oak_admin_session cookie, forwards the Bearer token to Express,
 *   and ensures the session is ACTIVE and belongs to an ADMIN role.
 * - Unauthenticated or revoked sessions fail closed and redirect to /login immediately.
 * - Renders the mandated sidebar with official crest logo and immutable menu order (§7).
 *
 * @param props.children Page component to render inside the main workspace.
 */
export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}): Promise<React.JSX.Element> {
  const cookieStore = await cookies();
  const cookieHeader = cookieStore.toString();
  const session = await getAdminSession(cookieHeader);

  if (!session) {
    redirect("/login");
  }

  return (
    <div className="shell">
      <AdminSidebar />
      <main className="workspace">{children}</main>
    </div>
  );
}
