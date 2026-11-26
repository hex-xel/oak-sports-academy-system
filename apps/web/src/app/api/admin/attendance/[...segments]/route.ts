import type { NextRequest, NextResponse } from "next/server";
import { proxyAttendance } from "@/lib/attendance-proxy";

type Context = { params: Promise<{ segments: string[] }> };

/**
 * Read a fixed attendance class/day/original operation through the HttpOnly Admin session.
 * @param request Incoming Next request. @param context Server-selected catch-all segments.
 * @returns No-store authenticated API result or safe failure; no writes or automatic retry.
 * @throws Framework parameter-resolution failures; proxy transport errors become safe responses.
 */
export async function GET(request: NextRequest, context: Context): Promise<NextResponse> {
  return proxyAttendance(request, (await context.params).segments);
}

/**
 * Send one confirmed mark/correction batch to the fixed attendance API.
 * @param request JSON request subject to proxy origin/path/byte checks. @param context Server-selected segments.
 * @returns No-store committed receipt or safe failure; uncertain saves require original-operation reconciliation.
 * @throws Framework parameter-resolution failures; proxy transport errors become safe responses.
 */
export async function POST(request: NextRequest, context: Context): Promise<NextResponse> {
  return proxyAttendance(request, (await context.params).segments);
}
