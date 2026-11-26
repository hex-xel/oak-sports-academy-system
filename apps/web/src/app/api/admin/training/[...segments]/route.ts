import type { NextRequest,NextResponse } from "next/server";
import { proxyModules } from "@/lib/module-progress-proxy";
type Context={params:Promise<{segments:string[]}>};
/** Fixed authorized read routes; tokens remain server-side. Returns no-store safe JSON; no mutations. */
export async function GET(request:NextRequest,context:Context):Promise<NextResponse>{return proxyModules(request,(await context.params).segments);}
/** Same-origin confirmed assessment/correction only; bounded JSON and original-operation recovery on unknown results. */
export async function POST(request:NextRequest,context:Context):Promise<NextResponse>{return proxyModules(request,(await context.params).segments);}
