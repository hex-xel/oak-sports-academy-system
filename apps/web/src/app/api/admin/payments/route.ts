import type { NextRequest, NextResponse } from "next/server";
import { proxyPayment } from "@/lib/payment-proxy";

/** Read bounded Admin payments; delegates cookie/session and no-store handling, with safe errors and no writes. */
export function GET(request: NextRequest): Promise<NextResponse> {
  return proxyPayment(request, "list");
}
