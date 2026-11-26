"use client";

import { AdminProgress } from "../AdminProgress";
import { useEffect,useMemo,useRef,useState,useSyncExternalStore } from "react";
import Link from "next/link";
import { createModuleClient } from "./module-client";
import { createModuleState } from "./module-state";
import { Module3Panel } from "./Module3Panel";
import {Module3ChecklistPanel} from "./Module3ChecklistPanel";
import {ModuleChecklistPanel} from "./ModuleChecklistPanel";
import { TrainingFees } from "../TrainingFees";
import "./module-progress.css";
const time=(value:string)=>new Date(value).toLocaleString("en-PH",{timeZone:"Asia/Manila",dateStyle:"medium",timeStyle:"short",hour12:true});
/** Approved Training assessment workspace. Explicit notes/confirmation and actor-bound recovery; includes the selected Student’s Module 3 evaluation and promotion. */
export function ModuleProgressManager({ initialFees = false }: { initialFees?: boolean }):React.JSX.Element{
 const client=useMemo(()=>createModuleClient(),[]),controller=useMemo(()=>createModuleState(client),[client]);
 const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);
 const [sessionAttempt,setSessionAttempt]=useState(0);
 const [checklistLocked,setChecklistLocked]=useState(false);
 const [module3Locked,setModule3Locked]=useState(false);
 const [ready,setReady]=useState(false),[sessionError,setSessionError]=useState(false),[fees,setFees]=useState(initialFees),[clock,setClock]=useState(Date.now());
 const dialog=useRef<HTMLDialogElement>(null),back=useRef<HTMLButtonElement>(null),opener=useRef<HTMLElement|null>(null),detailHeading=useRef<HTMLHeadingElement>(null);
 const wait=Math.max(0,Math.ceil((state.retryAt-clock)/1000));const locked=state.busy||state.denied||wait>0;const selected=state.detail;
 useEffect(()=>{let active=true;void client.identity().then(id=>{if(active){controller.setAccount(id);setReady(true);void controller.load(false,false);}}).catch(()=>{if(active)setSessionError(true);});
  const check=()=>{void controller.checkAccount();};window.addEventListener("focus",check);
  return()=>{active=false;controller.setAccount(null);window.removeEventListener("focus",check);};},[client,controller,sessionAttempt]);
 useEffect(()=>{if(state.retryAt<=Date.now())return;setClock(Date.now());const timer=window.setInterval(()=>setClock(Date.now()),1000);return()=>window.clearInterval(timer);},[state.retryAt]);
 useEffect(()=>{const warn=(event:BeforeUnloadEvent)=>{if(state.pending||state.review||state.note.trim()){event.preventDefault();event.returnValue="";}};window.addEventListener("beforeunload",warn);return()=>window.removeEventListener("beforeunload",warn);},[state.pending,state.review,state.note]);
 useEffect(()=>{const navigate=(event:MouseEvent)=>{if(!(event.target instanceof Element)||!event.target.closest("a[href]"))return;
  if(!controller.guardNavigation()||(state.note.trim()&&!window.confirm("Discard the unsaved assessment note and leave Training?"))){event.preventDefault();event.stopPropagation();}};
  document.addEventListener("click",navigate,true);return()=>document.removeEventListener("click",navigate,true);},[controller,state.note]);
 useEffect(()=>{if(state.review){opener.current=document.activeElement as HTMLElement;dialog.current?.showModal();back.current?.focus();}else dialog.current?.close();},[state.review]);
 const blocked=!!state.pending||!!state.review||checklistLocked||module3Locked;const dirty=blocked||!!state.note.trim();
 return <section className="module-workspace">
  <div className="top-bar"><div><small>Administrator / Training</small><h1>Training</h1></div></div>
  <div className="module-tabs" role="group" aria-label="Training sections">
   <button className={!fees?"":"secondary"} aria-pressed={!fees} onClick={()=>setFees(false)}>Module progress</button>
   <button className={fees?"":"secondary"} aria-pressed={fees} disabled={dirty||state.busy} onClick={()=>setFees(true)}>Offer fees</button>
   <Link className="admin-action-link secondary" href="/training/belt-evaluations" prefetch={false}>Belt evaluation applications</Link>
   <Link className="admin-action-link secondary" href="/training/renewals-due" prefetch={false}>Due renewals</Link>
  </div>
  {dirty&&!fees&&<p className="muted">Finish the decision or discard unsaved assessment input before switching to Offer fees.</p>}
  {fees?<TrainingFees/>:<>
   <p className="notice">Record the module checklist after ten qualifying Present sessions. Either recorded result unlocks the next module; the recommendation advises whether to proceed or repeat. Payment and attendance alone do not complete a module or award a belt.</p>
   {(!ready&&!sessionError)&&<p role="status">Restoring Admin session…</p>}
   {(sessionError||state.denied)&&<div className="notice error" role="alert">Admin session unavailable. Private records have been cleared. <Link href="/login">Sign in again</Link><div className="module-actions"><button className="secondary" onClick={()=>{setSessionError(false);setReady(false);setSessionAttempt(n=>n+1);}}>Reload Admin session</button></div></div>}
   {state.notice&&<p className="notice" role="status">{state.notice}</p>}
   {state.error&&!state.denied&&<p className="notice error" role="alert">{state.error}</p>}
   {wait>0&&<p role="status">Retry available in {wait} seconds. Your note is kept.</p>}
   <AdminProgress label={state.busy && !state.checkingAccount && !state.review ? (state.pending ? "Processing the original module decision…" : "Loading module progress…") : ""} />
   {state.pending&&<div className="card module-stack" role="status"><h2>Check the original decision</h2>
    <p>The save result is uncertain. Keep this page open and check the original operation before another change.</p>
    <div className="module-actions"><button disabled={locked} onClick={()=>{void controller.recover();}}>Check original result</button>
    {state.canRetry&&<button className="secondary" disabled={locked} onClick={()=>{void controller.retryOriginal();}}>Retry original decision</button>}</div></div>}
   {ready&&!state.denied&&<div className="module-columns">
    <section className="card module-stack" aria-labelledby="module-students"><h2 id="module-students">Choose a Student</h2>
     <p className="muted">Paid Newly White Belt Students. Experienced training does not use assessed modules.</p>
     <form className="module-search" onSubmit={e=>{e.preventDefault();void controller.load();}}><div><label htmlFor="module-search">Search paid Students</label>
      <input id="module-search" value={state.search} maxLength={80} disabled={locked||blocked} onChange={e=>controller.search(e.target.value)}/></div>
      <button disabled={locked||blocked}>Search</button></form>
     {state.page?.items.length===0&&<p>No paid Students match this search. Clear the search and try again.</p>}
     <div className="module-students">{state.page?.items.map(row=><button key={row.studentId} className="secondary" disabled={locked||blocked}
      aria-pressed={selected?.studentId===row.studentId} onClick={()=>{if(state.note.trim()&&!window.confirm("Discard the unsaved note and open another Student?"))return;void controller.select(row.studentId,row.studentName).then(()=>detailHeading.current?.focus());}}>{row.studentName}</button>)}</div>
     {state.page?.nextCursor&&<button className="secondary" disabled={locked||blocked} onClick={()=>{void controller.load(true);}}>Load more Students</button>}
     <button className="secondary" disabled={locked||blocked} onClick={()=>{void controller.load();}}>Reload Student list</button>
    </section>
    <section className="card module-stack" aria-labelledby="module-selected"><h2 id="module-selected" ref={detailHeading} tabIndex={-1}>{selected?state.studentName:"Module progress"}</h2>
     {!selected&&<p>Select a paid Student to view their progress and assessment history.</p>}
     {selected&&<>
      <button className="secondary module-reload" disabled={locked||blocked} onClick={()=>{void controller.refresh();}}>Reload current progress</button>
      {state.stale&&<p className="notice">Showing last loaded progress. Reload before recording another decision. Your note is kept.</p>}
      {selected.modules.map(row=><section className="module-record" key={row.module}><div className="module-heading"><h3>Module {row.module} · {row.module===1?"Basic Fundamentals":"Training Development"}</h3>
       <span className="module-badge">{row.state==="Completed"?"Completed":row.module===2&&selected.modules[0]?.state!=="Completed"?"Locked":"In progress"}</span></div>
       {row.completedAt&&<p>Completed {time(row.completedAt)} (Manila)</p>}
       {!row.hasPaidTraining&&<p className="muted">Confirmed training for this module is required before completion.</p>}
       {row.state==="Completed"&&!row.canReverse&&<p className="notice">A dependent Pending or Confirmed Module 2 payment, or completed Module 2, blocks reversal. Reject a dependent Pending claim first; Confirmed history stays protected.</p>}
       <p className="muted">Use the evaluation checklist below to record an assessed result.</p>
       <div className="module-actions"><button className="secondary" disabled={locked||blocked||state.stale||!row.canReverse} onClick={()=>controller.review(row.module,"REVERSE")}>Reverse Module {row.module} completion</button></div>
      </section>)}
      <div><label htmlFor="module-note">Correction reason (required for reversal)</label>
       <textarea id="module-note" maxLength={300} rows={4} disabled={locked||blocked||state.stale} value={state.note} onChange={e=>controller.edit(e.target.value)} aria-describedby="module-note-help"/>
       <p id="module-note-help" className="muted">{state.note.length}/300 characters. Private to authorized Admins. Explain a completion correction; Student-visible evaluation remarks belong in the checklist below.</p></div>
      <button className="secondary module-reload" disabled={locked||blocked||!state.note} onClick={()=>controller.edit("")}>Discard note</button>
      <ModuleChecklistPanel key={`checklist-${selected.studentId}`} studentId={selected.studentId} studentName={state.studentName}
       disabled={locked||module3Locked||!!state.pending||!!state.review||!!state.note.trim()||state.stale} onLockChange={setChecklistLocked} onSaved={()=>{void controller.refresh();}}/>
      <Module3ChecklistPanel key={`module3-checklist-${selected.studentId}`} studentId={selected.studentId} studentName={state.studentName}
       disabled={locked||checklistLocked||!!state.pending||!!state.review||!!state.note.trim()||state.stale} onLockChange={setModule3Locked} onSaved={()=>{void controller.refresh();}}/>
      <Module3Panel key={selected.studentId} studentId={selected.studentId} disabled={locked||blocked} />
      <section className="module-stack"><h3>Assessment history</h3>{selected.history.length===0&&<p>No assessment decisions recorded.</p>}
       {selected.history.map(row=><article className="module-record" key={row.id}><strong>Module {row.module} · {row.action==="COMPLETE"?"Completed":"Completion reversed"}</strong>
        <p>{time(row.recordedAt)} (Manila) · Version {row.version}</p><p className="module-note">{row.note}</p></article>)}
       {selected.nextCursor&&<button className="secondary" disabled={locked||blocked} onClick={()=>{void controller.refresh(true);}}>Load earlier decisions</button>}
      </section>
     </>}
    </section>
   </div>}
  </>}
  <dialog ref={dialog} aria-labelledby="module-confirm-title" onCancel={e=>{if(state.busy)e.preventDefault();else controller.cancel();}}
   onClose={()=>{controller.cancel();if(opener.current?.isConnected)opener.current.focus();}}>
   <div className="module-stack"><h2 id="module-confirm-title">{state.review?.action==="COMPLETE"?"Complete":"Reverse completion of"} Module {state.review?.module}?</h2>
    <AdminProgress label={state.busy ? (state.review?.action === "COMPLETE" ? "Recording module completion…" : "Reversing module completion…") : ""} />
    <p>{state.studentName} · Version {state.review?.input.expectedVersion}</p>
    <p className="module-note">{state.review&&("assessmentNote" in state.review.input?state.review.input.assessmentNote:state.review.input.reason)}</p>
    <p>The decision and private note will be recorded. Package balances, attendance, belt and Student type stay unchanged.</p>
    <div className="module-actions"><button ref={back} className="secondary" disabled={state.busy} onClick={()=>controller.cancel()}>Go back</button>
    <button disabled={locked} onClick={()=>{void controller.confirm();}}>{state.review?.action==="COMPLETE"?`Complete Module ${state.review.module}`:"Reverse completion"}</button></div>
   </div>
  </dialog>
 </section>;
}
