import type { NextRequest, NextResponse } from "next/server";
import { proxyPayment } from "@/lib/payment-proxy";

/** Stream a bounded private receipt through the authenticated Admin proxy. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return proxyPayment(request, "renewal-receipt", (await params).id);
}
