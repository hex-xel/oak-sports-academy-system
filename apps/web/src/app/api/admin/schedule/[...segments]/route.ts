import type { NextRequest, NextResponse } from "next/server";
import { proxyScheduling } from "@/lib/scheduling-proxy";
type Context = { params: Promise<{ segments: string[] }> };
/** Read one fixed allowlisted scheduling resource through the HttpOnly session; no-store, no mutation. */
export async function GET(request: NextRequest, context: Context): Promise<NextResponse> {
  return proxyScheduling(request, (await context.params).segments);
}
/** Submit one explicit operation to a fixed scheduling target; proxy independently checks CSRF and body size. */
export async function POST(request: NextRequest, context: Context): Promise<NextResponse> {
  return proxyScheduling(request, (await context.params).segments);
}
/** Revise one versioned Draft/resource via a validated UUID target; no automatic mutation retry. */
export async function PATCH(request: NextRequest, context: Context): Promise<NextResponse> {
  return proxyScheduling(request, (await context.params).segments);
}
