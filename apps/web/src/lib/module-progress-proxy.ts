import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "./session";
import { callApi } from "./api";
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const headers={"Cache-Control":"no-store"};const maxBytes=4096;
const fail=(status:number,code:string,message:string)=>NextResponse.json({code,message},{status,headers});
/** Fixed module picker/progress/completion/correction/recovery BFF. Same-origin bounded JSON writes; server-only cookie. Safe errors, no retry or user-selected upstream. */
export async function proxyModules(request:NextRequest,segments:readonly string[]):Promise<NextResponse>{
 const token=extractAdminToken(request.headers.get("cookie"));if(!token)return fail(401,"UNAUTHENTICATED","Sign in required.");
 const [kind,id,part,module,action]=segments;const write=request.method==="POST";
 const picker=segments.length===1&&kind==="students";
 const detail=segments.length===3&&kind==="students"&&uuid.test(id??"")&&part==="progress";
 const operation=segments.length===2&&kind==="module-operations"&&uuid.test(id??"");
 const checklist=segments.length===3&&kind==="students"&&uuid.test(id??"")&&part==="module-results";
 const module3Checklist=segments.length===3&&kind==="students"&&uuid.test(id??"")&&part==="module-3-results";
 const checklistOperation=segments.length===2&&kind==="module-result-operations"&&uuid.test(id??"");
 const change=segments.length===5&&kind==="students"&&uuid.test(id??"")&&part==="modules"&&(module==="1"||module==="2")&&(action==="completion"||action==="correction");
 const module3Target=kind==="students"&&uuid.test(id??"")&&part==="module-3";
 const module3Read=module3Target&&segments.length===3;
 const module3Write=module3Target&&segments.length===4&&(module==="evaluation"||module==="promotion");
 if(!(request.method==="GET"&&(picker||detail||operation||module3Read||checklist||module3Checklist||checklistOperation))&&!(write&&(change||module3Write||checklist||module3Checklist)))return fail(400,"VALIDATION_ERROR","Invalid module route.");
 const query=request.nextUrl.searchParams;const allowed=write?[]:(operation||module3Read||module3Checklist||checklistOperation)?["activity"]:picker?["activity","limit","cursor","search"]:["activity","limit","cursor"];
 for(const key of query.keys())if(!allowed.includes(key)||query.getAll(key).length!==1)return fail(400,"VALIDATION_ERROR","Invalid module query.");
 if(write){let origin=request.headers.get("origin");if(!origin){try{origin=new URL(request.headers.get("referer")??"").origin;}catch{origin=null;}}
 if(origin!==request.nextUrl.origin)return fail(403,"FORBIDDEN","Cross-origin request blocked.");
 if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type")??""))return fail(400,"VALIDATION_ERROR","JSON object required.");}
  let body: string | undefined;
  if (write) {
    const declared = request.headers.get("content-length");
    if (declared !== null && (!/^\d+$/.test(declared) || !Number.isSafeInteger(Number(declared)))) return fail(400, "VALIDATION_ERROR", "Invalid request length.");
    if (Number(declared ?? "0") > maxBytes) return fail(413, "PAYLOAD_TOO_LARGE", "Request too large.");
    try {
      const reader = request.body?.getReader();
      if (!reader) return fail(400, "VALIDATION_ERROR", "JSON object required.");
      const decoder = new TextDecoder("utf-8", { fatal: true }); let bytes = 0; let content = "";
      try {
        for (;;) {
          const chunk = await reader.read(); if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > maxBytes) { await reader.cancel(); return fail(413, "PAYLOAD_TOO_LARGE", "Request too large."); }
          content += decoder.decode(chunk.value, { stream: true });
        }
        content += decoder.decode();
      } finally { reader.releaseLock(); }
      const value: unknown = JSON.parse(content);
      if (!value || typeof value !== "object" || Array.isArray(value)) return fail(400, "VALIDATION_ERROR", "JSON object required.");
      body = JSON.stringify(value);
    } catch { return fail(400, "VALIDATION_ERROR", "Invalid JSON payload."); }
  }

 try{
 const route=`training/${segments.map(encodeURIComponent).join("/")}`;
 const result=await callApi<unknown>(`/api/v1/admin/${route}${query.size?`?${query}`:""}`,{method:write?"POST":"GET",cache:"no-store",headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json"},...(body===undefined?{}:{body})});
 return NextResponse.json(result.ok?result.data:result.error,{status:result.status,headers:{...headers,...(!result.ok&&result.retryAfter?{"Retry-After":result.retryAfter}:{})}});
 }catch{return fail(502,"INTERNAL_ERROR",write?"Save result is unknown. Check the original operation before another change.":"Could not load module progress. Please retry.");}
}
