import type { NextRequest, NextResponse } from "next/server";
import { proxyTraining } from "@/lib/training-proxy";
/** Current-session bounded offer list, fixed upstream and no-store; safe errors, no fee edit. */
export function GET(request: NextRequest): Promise<NextResponse> { return proxyTraining(request); }
