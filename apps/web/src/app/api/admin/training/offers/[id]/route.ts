import type { NextRequest, NextResponse } from "next/server";
import { proxyTraining } from "@/lib/training-proxy";
/** Read the actual UUID target through the session-bound fixed BFF; no-store and no fee mutation. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return proxyTraining(request, (await params).id);
}
/** Explicit versioned fee-only PATCH; existing CSRF/API permission checks apply, never auto-retries. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return proxyTraining(request, (await params).id, true);
}
