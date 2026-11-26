import type { NextRequest } from "next/server";
import { proxyPayment } from "@/lib/payment-proxy";

/** GET private receipt view metadata for one authenticated Admin payment; no query or user-selected URL. */
export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return proxyPayment(request, "receipt", (await context.params).id);
}
