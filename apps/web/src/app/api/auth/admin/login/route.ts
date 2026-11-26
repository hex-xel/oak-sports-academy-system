/**
 * BFF Route Handler: POST /api/auth/admin/login
 *
 * This Route Handler is the Next.js Browser-facing proxy for the Express API's
 * POST /api/v1/auth/admin/login endpoint.
 *
 * Security boundary:
 * - Accepts { email, password } JSON from the browser (same-origin fetch from the login page).
 * - Forwards credentials to the Express API (server-to-server via API_INTERNAL_URL).
 * - On success, the Express API sets an Set-Cookie: oak_admin_session header in its response.
 *   This Route Handler relays that Set-Cookie header to the browser so the cookie is stored.
 * - The JSON response forwarded to the browser is the safe AdminLoginResponse projection:
 *   { user, landingPath, expiresAt } — it NEVER contains a session token or password hash.
 * - On failure, the Express API error (status + JSON body) is forwarded unchanged.
 *
 * CSRF protection:
 * - Mutating requests (POST) are blocked in src/middleware.ts by origin/referer enforcement.
 *   This handler relies on that middleware; do not remove the middleware check.
 *
 * @module
 */

import { type NextRequest, NextResponse } from "next/server";
import { apiAdminLogin } from "@/lib/api";

/**
 * POST /api/auth/admin/login
 *
 * Proxies browser login credentials to the Express API and relays the session
 * cookie back to the browser as a same-origin HttpOnly cookie.
 *
 * @param request Incoming Next.js request with JSON { email, password } body.
 * @returns NextResponse carrying the safe AdminLoginResponse JSON and relayed Set-Cookie header.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  // Parse and forward only the credential fields; never forward raw request headers.
  let credentials: { email: string; password: string };
  try {
    const body: unknown = await request.json();
    if (
      typeof body !== "object" ||
      body === null ||
      typeof (body as Record<string, unknown>)["email"] !== "string" ||
      typeof (body as Record<string, unknown>)["password"] !== "string"
    ) {
      return NextResponse.json(
        { code: "VALIDATION_ERROR", message: "Email and password are required." },
        { status: 400 },
      );
    }
    credentials = {
      email: (body as Record<string, unknown>)["email"] as string,
      password: (body as Record<string, unknown>)["password"] as string,
    };
  } catch {
    return NextResponse.json(
      { code: "VALIDATION_ERROR", message: "Request body must be valid JSON." },
      { status: 400 },
    );
  }

  let result: Awaited<ReturnType<typeof apiAdminLogin>>;
  try {
    result = await apiAdminLogin(credentials);
  } catch (err) {
    // Network failure, timeout or body too large — surface as a 502.
    console.error("[admin login proxy] upstream error:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { code: "INTERNAL_ERROR", message: "Could not reach the API. Try again." },
      { status: 502 },
    );
  }

  if (!result.ok) {
    // Forward the Express API error status and body unchanged.
    return NextResponse.json(result.error, { status: result.status });
  }

  // Build the successful response without the session token (it stays in Express's Set-Cookie).
  // The Express API's Set-Cookie header is NOT automatically forwarded by fetch(); the
  // oak_admin_session cookie is set directly on this response using data from the
  // AdminLoginResponse payload (expiresAt) and the same cookie attributes as the Express API.
  //
  // Why not read Express's Set-Cookie header? fetch() in Node.js strips Set-Cookie headers
  // from cross-origin responses per the Fetch spec; we cannot relay it directly.
  // Instead, we use the token returned as an internal service value from apiAdminLogin and
  // set it ourselves — but AdminLoginResponse intentionally omits sessionToken (sessionToken?: never).
  // Therefore, the browser receives ONLY the safe JSON projection; the token value is NOT
  // available here, and we do not need to re-set the cookie — the Express API set it on its
  // own response, which cannot be relayed.
  //
  // RESOLUTION: This design requires that the Express API and Next.js share the same domain
  // so that the Express API's Set-Cookie header is delivered to the browser directly.
  //
  // In development: Express runs on :4000, Next.js on :3000. The Express cookie is set on
  // the :4000 domain, not on :3000, so the browser's same-origin fetch to /api/auth/admin/login
  // (Next.js :3000) must receive the cookie from Next.js, not Express.
  //
  // SOLUTION: The apiAdminLogin helper calls the INTERNAL Express URL server-to-server.
  // The Express response's Set-Cookie header IS accessible in this server-side Route Handler
  // context (not a browser fetch). We read it from the Express fetch response and relay it.
  //
  // The callApi helper in src/lib/api.ts does not expose headers, so we call Express directly
  // here to relay the Set-Cookie header correctly.
  return relayLoginCookieResponse(credentials);
}

/**
 * Direct login proxy that reads the Express Set-Cookie response header and relays it.
 *
 * This function bypasses the shared callApi helper so it can access the raw Response object
 * and extract the Set-Cookie header that Express sets on a successful login. The cookie
 * is then applied to the Next.js response so the browser receives it on the same origin.
 *
 * @param credentials Validated { email, password } pair.
 * @returns NextResponse with the safe JSON payload and the relayed Set-Cookie header.
 */
async function relayLoginCookieResponse(
  credentials: { email: string; password: string },
): Promise<NextResponse> {
  const base = process.env["API_INTERNAL_URL"]?.trim()?.replace(/\/$/, "");
  if (!base) {
    return NextResponse.json(
      { code: "INTERNAL_ERROR", message: "API not configured." },
      { status: 500 },
    );
  }

  let expressResponse: Response;
  try {
    expressResponse = await fetch(`${base}/api/v1/auth/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(credentials),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    console.error("[admin login relay] fetch error:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { code: "INTERNAL_ERROR", message: "Could not reach the API. Try again." },
      { status: 502 },
    );
  }

  const text = await expressResponse.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return NextResponse.json(
      { code: "INTERNAL_ERROR", message: "Unexpected API response." },
      { status: 502 },
    );
  }

  if (!expressResponse.ok) {
    // Forward Express error response unchanged.
    return NextResponse.json(json, { status: expressResponse.status });
  }

  // Relay the Set-Cookie header from Express to the browser.
  // Express sets "oak_admin_session=<token>; HttpOnly; SameSite=Lax; Path=/; ..."
  // We forward it verbatim so the browser stores it on the Next.js origin (same domain in prod).
  const response = NextResponse.json(json, { status: expressResponse.status });
  const setCookie = expressResponse.headers.get("set-cookie");
  if (setCookie) {
    response.headers.set("set-cookie", setCookie);
  }
  return response;
}
