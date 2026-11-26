import type { NextRequest, NextResponse } from "next/server";
import { proxyPayment } from "@/lib/payment-proxy";

/** Fixed matching-delivery retry with cookie/CSRF/no-store boundaries; never forwards a payment decision. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; deliveryId: string }> }): Promise<NextResponse> {
  const { id, deliveryId } = await params;
  return proxyPayment(request, "retry", id, deliveryId);
}
