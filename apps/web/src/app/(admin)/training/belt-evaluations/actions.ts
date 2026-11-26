"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { callApi } from "@/lib/api";
import { extractAdminToken } from "@/lib/session";

/**
 * Submit the confirmed review for the current Administrator.
 * @param id Application selected from the pending queue.
 * @param previous Previous form response.
 * @param form Submitted confirmation marker.
 * @returns Safe text on failure or null after refreshing the queue.
 */
export async function markBeltApplicationReviewed(id: string, previous: string | null, form: FormData): Promise<string | null> {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id) || form.get("confirmed") !== "true") {
    return "Confirm the application review and try again.";
  }
  const token = extractAdminToken((await cookies()).toString());
  if (!token) redirect("/login");
  const result = await callApi<{ id: string }>(`/api/v1/admin/training/belt-evaluation-applications/${id}/review`, {
    method: "POST", cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ confirmed: true }),
  }).catch(() => null);
  if (result?.status === 401) redirect("/login?expired=true");
  if (!result?.ok) return result?.status === 403 ? "You do not have permission to review applications."
    : "Review could not be confirmed. Try again.";
  revalidatePath("/training/belt-evaluations");
  return null;
}
