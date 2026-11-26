/** Sends same-origin Admin requests to sign-in when the server rejects the session. */
export async function adminFetch(path: string, options?: RequestInit): Promise<Response> {
  const response = await fetch(path, options);
  if (response.status === 401 && path.startsWith("/api/admin/") &&
      typeof window !== "undefined" && !options?.signal?.aborted) {
    window.location.replace("/login?expired=true");
  }
  return response;
}
