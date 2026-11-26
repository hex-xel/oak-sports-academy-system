"use client";
import {useCallback,useEffect,useRef,useState} from "react";
import Link from "next/link";
import type {ChurnPage,ChurnEvent} from "@oak/shared";
import {adminFetch} from "@/lib/admin-fetch";
import {AdminBackLink} from "../AdminBackLink";
import "./churn.css";
type Intent={id:string;body:{operationId:string;expectedVersion:number;confirmed:true;kind:"ASSESS"|"FOLLOW_UP";assessmentVersion?:number;status?:string;note?:string}};
const date=(value:string)=>new Date(value).toLocaleString("en-PH",{timeZone:"Asia/Manila",dateStyle:"medium",timeStyle:"short"});
/** Full synthetic Admin risk workflow: bounded search/filter/details, immutable server assessments and manual follow-up.
 * @returns Approved cards/table with explicit confirmation, stale/error/cooldown and original-operation recovery states.
 * @remarks No actual Student data, messages, restrictions or enrollment writes. Save intents stay locked until resolved.
 */
export function ChurnDashboard(){
 const [page,setPage]=useState<ChurnPage|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState<string|null>(null),[notice,setNotice]=useState<string|null>(null);
 const [search,setSearch]=useState(""),[filter,setFilter]=useState("All"),[followFilter,setFollowFilter]=useState("All"),[selected,setSelected]=useState<string|null>(null),[offset,setOffset]=useState(0);
 const [status,setStatus]=useState("Open"),[note,setNote]=useState(""),[review,setReview]=useState<Intent|null>(null),[pending,setPending]=useState<Intent|null>(null),[retryAt,setRetryAt]=useState(0),[now,setNow]=useState(Date.now());
 const active=useRef(true),lock=useRef(false),intentRef=useRef<Intent|null>(null);
 const reviewHeading=useRef<HTMLHeadingElement>(null),detailHeading=useRef<HTMLHeadingElement>(null);
 useEffect(()=>{if(review)reviewHeading.current?.focus();},[review]);
 useEffect(()=>{if(selected)detailHeading.current?.focus();},[selected]);
 const fail=useCallback(async(response:Response)=>{if(response.status===403)setPage(null);if(response.status===429){const seconds=Number(response.headers.get("Retry-After"));setRetryAt(Date.now()+(Number.isFinite(seconds)&&seconds>0?Math.min(seconds,3600):60)*1000);}throw new Error(response.status===403?"You do not have access to this workspace.":response.status===409?"The record changed. Refresh before preparing a new action.":response.status===429?"Too many requests. Wait for the countdown, then retry.":"The request could not be completed. Retry when your connection is ready.");},[]);
 const load=useCallback(async(interactive=false)=>{
  if(lock.current)return;lock.current=true;setBusy(true);setError(null);
  try{const response=await adminFetch(`/api/admin/churn?activity=${interactive?"interactive":"background"}`);if(!response.ok)await fail(response);const value=await response.json() as ChurnPage;
   if(value.synthetic!==true||!Array.isArray(value.items)||value.items.length>100)throw new Error("Unexpected risk response. Please retry.");
   if(active.current)setPage(value);
  }catch(reason){if(active.current)setError(reason instanceof Error?reason.message:"Could not load synthetic risk.");}finally{lock.current=false;if(active.current)setBusy(false);}
 },[fail]);
 useEffect(()=>{active.current=true;void load();return()=>{active.current=false;};},[load]);
 useEffect(()=>{if(!retryAt)return;const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[retryAt]);
 useEffect(()=>{
  const warn=(event:BeforeUnloadEvent)=>{if(intentRef.current)event.preventDefault();};
  const keepIntent=(event:MouseEvent)=>{if(intentRef.current&&event.target instanceof Element&&event.target.closest("a")){event.preventDefault();event.stopPropagation();setError("Check the original save before leaving this page.");}};
  window.addEventListener("beforeunload",warn);document.addEventListener("click",keepIntent,true);
  return()=>{window.removeEventListener("beforeunload",warn);document.removeEventListener("click",keepIntent,true);};
 },[]);
 const wait=Math.max(0,Math.ceil((retryAt-now)/1000)),disabled=busy||wait>0;
 const row=page?.items.find(item=>item.id===selected);
 const latestAssessment=row?.history.find(event=>event.kind==="ASSESS");
 const followStatus=(item:ChurnPage["items"][number])=>{const assessment=item.history.find(event=>event.kind==="ASSESS");return item.history.find(event=>event.kind==="FOLLOW_UP"&&event.assessmentVersion===assessment?.version)?.status??(assessment?"Open":"Not assessed");};
 const filtered=(page?.items??[]).filter(item=>(!search.trim()||`${item.name} ${item.id} ${item.program}`.toLowerCase().includes(search.trim().toLowerCase()))&&(filter==="All"||item.current.classification===filter)&&(followFilter==="All"||followStatus(item)===followFilter));
 const visible=filtered.slice(offset,offset+10);
 async function save(intent:Intent){
  if(lock.current||Date.now()<retryAt)return;lock.current=true;intentRef.current=intent;setPending(intent);setReview(null);setBusy(true);setError(null);setNotice(null);
  let refresh=false;
  try{const response=await adminFetch(`/api/admin/churn/${intent.id}`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(intent.body)});
   if(!response.ok){if([400,403,409,422,429].includes(response.status)){intentRef.current=null;setPending(null);}await fail(response);}
   const value=await response.json() as {receipt:ChurnEvent};if(value.receipt?.operationId!==intent.body.operationId)throw new Error("Save result was not confirmed. Check the original operation.");
   intentRef.current=null;setPending(null);setNotice("Saved. Synthetic records only; no Student was contacted automatically.");setNote("");refresh=true;
  }catch(reason){if(active.current)setError(reason instanceof Error?reason.message:"Save result unknown. Check the original operation.");}
  finally{lock.current=false;if(active.current){setBusy(false);if(refresh)void load(true);}}
 }
 async function recover(){
  if(!pending||lock.current||wait)return;lock.current=true;setBusy(true);setError(null);let refresh=false;
  try{const response=await adminFetch(`/api/admin/churn/operations/${pending.body.operationId}`);if(!response.ok)await fail(response);
   const value=await response.json() as {receipt:ChurnEvent|null};
   if(value.receipt===null){setNotice("No committed result found. Retry the original save with its original inputs.");}
   else if(value.receipt.operationId===pending.body.operationId){intentRef.current=null;setPending(null);setNotice("Original save confirmed.");refresh=true;}
   else throw new Error("Unexpected recovery response.");
  }catch(reason){setError(reason instanceof Error?reason.message:"Recovery unavailable.");}finally{lock.current=false;setBusy(false);if(refresh)void load(true);}
 }
 function prepare(kind:"ASSESS"|"FOLLOW_UP"){
  if(!row||pending||disabled)return;
  setReview({id:row.id,body:{operationId:crypto.randomUUID(),expectedVersion:row.version,confirmed:true,kind,...(kind==="FOLLOW_UP"?{assessmentVersion:latestAssessment!.version,status,note:note.trim()}:{})}});
 }
 return <div className="churn-workspace">
  <AdminBackLink href="/students">Back to Students</AdminBackLink>
  <div className="top-bar"><div><small>Administrator / Students</small><h1>Churn Risk</h1></div><Link className="admin-action-link secondary" href="/students/churn-risk/scenario">Try a manual scenario</Link></div>
  <div className="notice info"><strong>Synthetic data only</strong><p>These are fictional Students and histories, separate from academy accounts. Results demonstrate CART rules; they are not validated real-world churn predictions. No automatic emails or account changes.</p></div>
  {page&&<p className="muted">Model: {page.modelVersion} · Dataset: {page.datasetVersion} · {page.trainingSamples} synthetic training records · Times: Asia/Manila</p>}
  {busy&&<p role="status">Loading or saving synthetic risk records…</p>}
  {error&&<div className="notice error" role="alert">{error}{page&&<p>Previously loaded records may be out of date. Refresh before a new action.</p>}</div>}
  {notice&&<p className="notice success" role="status">{notice}</p>}
  {wait>0&&<p role="status">Retry in {wait}s.</p>}
  {pending&&<section className="card"><h2>Check the original save</h2><p>The result is uncertain. Original inputs are retained; do not submit another action.</p><div className="actions"><button disabled={disabled} onClick={()=>void recover()}>Check original result</button><button disabled={disabled} onClick={()=>void save(pending)}>Retry original save</button></div></section>}
  <div className="actions"><button disabled={disabled||!!pending||!!review} onClick={()=>void load(true)}>Refresh records</button></div>
  {page&&<><div className="grid churn-stats"><div className="card"><h2>Synthetic Students</h2><strong className="number">{page.items.length}</strong></div><div className="card"><h2>At risk</h2><strong className="number">{page.items.filter(item=>item.current.classification==="At risk").length}</strong></div><div className="card"><h2>Low risk</h2><strong className="number">{page.items.filter(item=>item.current.classification==="Low risk").length}</strong></div></div>
  <section className="card"><h2>Synthetic risk dashboard</h2><div className="fields">
   <label>Search Student or program<input value={search} maxLength={100} onChange={event=>{setSearch(event.target.value);setOffset(0);}}/></label>
   <label>Risk classification<select value={filter} onChange={event=>{setFilter(event.target.value);setOffset(0);}}>{["All","At risk","Low risk"].map(value=><option key={value}>{value}</option>)}</select></label>
   <label>Follow-up status<select value={followFilter} onChange={event=>{setFollowFilter(event.target.value);setOffset(0);}}>{["All","Not assessed","Open","Contacted","Resolved"].map(value=><option key={value}>{value}</option>)}</select></label>
  </div>
  {!filtered.length?<p role="status">No synthetic Students match these filters.</p>:<div className="table-wrap" role="region" aria-label="Synthetic churn risk results; scroll horizontally" tabIndex={0}><table><thead><tr><th>Student</th><th>Program</th><th>Absence streak</th><th>Sessions left</th><th>Current risk</th><th>Follow-up</th><th>Action</th></tr></thead><tbody>{visible.map(item=><tr key={item.id}><th scope="row">{item.name}<br/><small>{item.id}</small></th><td>{item.program}</td><td>{item.current.inputs.consecutiveAbsences}</td><td>{item.current.inputs.remainingSessions}</td><td><span className={`badge ${item.current.classification==="At risk"?"badge-danger":"badge-forest"}`}>{item.current.classification}</span></td><td>{followStatus(item)}</td><td><button disabled={!!pending||!!review||busy} onClick={()=>{setSelected(item.id);setStatus("Open");setNote("");}}>View details</button></td></tr>)}</tbody></table></div>}
  <div className="actions"><button disabled={offset===0} onClick={()=>setOffset(value=>Math.max(0,value-10))}>Previous</button><span>{filtered.length?offset+1:0}–{Math.min(offset+10,filtered.length)} of {filtered.length}</span><button disabled={offset+10>=filtered.length} onClick={()=>setOffset(value=>value+10)}>Next</button></div>
  </section></>}
  {row&&<section className="card" aria-labelledby="churn-detail"><h2 ref={detailHeading} tabIndex={-1} id="churn-detail">{row.name} · {row.program}</h2>
   <p>Current classification: <strong>{row.current.classification}</strong> · Record revision {row.version}</p><h3>Why this result?</h3><ol>{row.current.path.map(step=><li key={step}>{step}</li>)}</ol><p>{row.current.suggestion}</p>
   <p>Settled synthetic attendance, oldest first: {row.attendance.length?row.attendance.join(" → "):"None"}. Granted sessions: {row.grantedSessions}. Present and Absent consume a session; Excused consumes none and breaks the unexcused absence streak.</p>
   <button disabled={disabled||!!pending||!!review||!!error} onClick={()=>prepare("ASSESS")}>Save current assessment</button>
   <h3>Manual follow-up</h3>{!latestAssessment?<p>Save an assessment before recording follow-up.</p>:<><p>For assessment revision {latestAssessment.version}. This records a manual action only.</p><label>Status<select value={status} disabled={disabled||!!pending||!!review} onChange={event=>setStatus(event.target.value)}>{["Open","Contacted","Resolved"].map(value=><option key={value}>{value}</option>)}</select></label><label>Follow-up note (optional; synthetic information only)<textarea value={note} maxLength={1000} disabled={disabled||!!pending||!!review} onChange={event=>setNote(event.target.value)}/></label><button disabled={disabled||!!pending||!!review||!!error} onClick={()=>prepare("FOLLOW_UP")}>Review follow-up</button></>}
   <h3>Saved history</h3>{!row.history.length?<p>No assessments or follow-ups recorded.</p>:<ol>{row.history.map(event=><li key={event.operationId}><strong>Revision {event.version} · {event.kind==="ASSESS"?event.assessment?.classification:event.status}</strong><p>{date(event.recordedAt)} · {event.kind==="ASSESS"?event.assessment?.modelVersion:`Follow-up for assessment ${event.assessmentVersion}`}</p>{event.assessment&&<ul>{event.assessment.path.map(step=><li key={step}>{step}</li>)}</ul>}{event.note&&<p>{event.note}</p>}</li>)}</ol>}{row.historyTruncated&&<p>Showing the latest 50 events plus the latest assessment when older. Earlier events remain stored.</p>}
  </section>}
  {review&&<section className="card notice warning" role="region" aria-label="Confirm synthetic risk action"><h2 ref={reviewHeading} tabIndex={-1}>Confirm {review.body.kind==="ASSESS"?"assessment":"follow-up"}</h2><p>{review.id} · {review.body.kind==="ASSESS"?"Save the current server-derived classification and decision path.":`${review.body.status}: ${review.body.note||"No note"}`}</p><div className="actions"><button disabled={disabled} onClick={()=>void save(review)}>Confirm save</button><button disabled={busy} onClick={()=>setReview(null)}>Cancel</button></div></section>}
 </div>;
}
