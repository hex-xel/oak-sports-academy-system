import { type NextRequest, NextResponse } from "next/server";
import { callApi } from "@/lib/api";
import { extractAdminToken } from "@/lib/session";

async function proxy(request: NextRequest, method: "GET" | "POST") {
  if (process.env.NODE_ENV !== "development") return new NextResponse(null, { status: 404 });
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401 });
  try {
    const result = await callApi("/api/v1/admin/dev-retention", {
      method,
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(method === "POST" && { body: await request.text() }),
    }, 30_000);
    return NextResponse.json(result.ok ? result.data : result.error, { status: result.status });
  } catch {
    return NextResponse.json({ code: "INTERNAL_ERROR" }, { status: 502 });
  }
}

/** Lists development cleanup cases for the current Administrator. */
export function GET(request: NextRequest) { return proxy(request, "GET"); }

/** Forwards a confirmed development fixture cleanup. */
export function POST(request: NextRequest) { return proxy(request, "POST"); }
