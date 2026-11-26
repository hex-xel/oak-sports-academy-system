import type { NextRequest, NextResponse } from "next/server";
import { proxyPayment } from "@/lib/payment-proxy";

/** Explicit versioned decision only; CSRF middleware and API permission/transaction boundaries apply. Never auto-retries. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return proxyPayment(request, "decision", (await params).id);
}
