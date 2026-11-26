import type { NextRequest, NextResponse } from "next/server";
import { proxyPayment } from "@/lib/payment-proxy";

/** Read one validated payment UUID; fixed upstream, HttpOnly session, no-store and safe failure response. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return proxyPayment(request, "detail", (await params).id);
}
