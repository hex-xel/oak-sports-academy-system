import type {NextRequest} from "next/server";
import {proxyChurn} from "@/lib/churn-proxy";
type Context={params:Promise<{path?:string[]}>};
/** Read authenticated synthetic risk or recover an own operation through fixed-upstream BFF. */
export async function GET(request:NextRequest,context:Context){return proxyChurn(request,(await context.params).path??[]);}
/** Forward a confirmed synthetic assessment/follow-up; never automatically retries. */
export async function POST(request:NextRequest,context:Context){return proxyChurn(request,(await context.params).path??[]);}
