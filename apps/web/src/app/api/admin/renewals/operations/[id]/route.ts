import type { NextRequest, NextResponse } from "next/server";
import { proxyPayment } from "@/lib/payment-proxy";

/** Forward this fixed Admin renewal operation using the authenticated payment proxy. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return proxyPayment(request, "renewal-operation", (await params).id);
}
