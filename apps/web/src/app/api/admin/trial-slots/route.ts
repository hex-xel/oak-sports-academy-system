import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "@/lib/session";
import { callApi } from "@/lib/api";

async function proxy(request: NextRequest): Promise<NextResponse> {
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) return NextResponse.json({ code: "UNAUTHENTICATED", message: "Sign in required." }, { status: 401 });
  let body: string | undefined;
  if (request.method === "POST") {
    try { body = JSON.stringify(await request.json()); }
    catch { return NextResponse.json({ message: "Invalid JSON payload." }, { status: 400 }); }
  }
  try {
    const result = await callApi<unknown>("/api/v1/admin/trial-slots", {
      method: request.method, cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body !== undefined ? { body } : {}),
    });
    return NextResponse.json(result.ok ? result.data : result.error, { status: result.status });
  } catch {
    return NextResponse.json({ message: "Trial schedules are unavailable. Please retry." }, { status: 502 });
  }
}

/** Read dated trial schedules through the authenticated, fixed-upstream BFF. */
export async function GET(request: NextRequest): Promise<NextResponse> { return proxy(request); }

/** Save a versioned trial slot; the API validates permissions, dates and capacity. */
export async function POST(request: NextRequest): Promise<NextResponse> { return proxy(request); }
