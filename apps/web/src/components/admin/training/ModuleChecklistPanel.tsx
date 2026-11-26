"use client";
import {useEffect,useMemo,useRef,useState,useSyncExternalStore} from "react";
import {MODULE_EVALUATION_CHECKLISTS,moduleEvaluationGuidance} from "../../../../../../packages/shared/src/module-evaluations";
import {AdminProgress} from "../AdminProgress";
import {createChecklistClient} from "./checklist-client";
import {createChecklistState} from "./checklist-state";
const time=(value:string)=>new Date(value).toLocaleString("en-PH",{timeZone:"Asia/Manila",dateStyle:"medium",timeStyle:"short",hour12:true});

/**
 * Render the selected Student's versioned Module 1/2 checklist editor and immutable result history.
 * @param props Parent-verified Student/name, external mutation lock and parent navigation-lock callback.
 * @returns Existing Training card/form/dialog states with explicit result, optional remarks and original-operation recovery.
 * @remarks Only saved results create notifications. No count-derived result, package grant or belt promotion occurs here.
 */
export function ModuleChecklistPanel({studentId,studentName,disabled,onLockChange,onSaved}:{studentId:string;studentName:string;disabled:boolean;onLockChange:(locked:boolean)=>void;onSaved?:()=>void}){
 const client=useMemo(()=>createChecklistClient(),[]),controller=useMemo(()=>createChecklistState(client),[client]);
 const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);
 const [attempt,setAttempt]=useState(0),[booting,setBooting]=useState(true),[bootError,setBootError]=useState(false),[clock,setClock]=useState(Date.now());
 const dialog=useRef<HTMLDialogElement>(null),cancel=useRef<HTMLButtonElement>(null),opener=useRef<HTMLElement|null>(null);
 const acknowledged=useRef<string|null>(null);
 const dirty=controller.isDirty(),pending=!!state.pending,reviewing=!!state.review;
 const seconds=Math.max(0,Math.ceil((state.retryAt-clock)/1000)),locked=disabled||booting||state.busy||state.denied||seconds>0;
 const source=state.page?.modules.find(item=>item.module===state.module),criteria=MODULE_EVALUATION_CHECKLISTS[state.module];
 useEffect(()=>{
  let alive=true;setBooting(true);setBootError(false);
  void client.identity().then(async actor=>{if(!alive) return;controller.setContext(actor,studentId);await controller.load();})
   .catch(()=>{if(alive){controller.setContext(null,null);setBootError(true);}}).finally(()=>{if(alive)setBooting(false);});
  const focus=()=>{void controller.checkAccount();};window.addEventListener("focus",focus);
  return()=>{alive=false;controller.setContext(null,null);window.removeEventListener("focus",focus);};
 },[client,controller,studentId,attempt]);
 useEffect(()=>{onLockChange(booting||state.busy||dirty||pending||reviewing);},[onLockChange,booting,state.busy,dirty,pending,reviewing]);
 useEffect(()=>()=>onLockChange(false),[onLockChange]);
 useEffect(()=>{if(state.receipt&&acknowledged.current!==state.receipt.operationId){acknowledged.current=state.receipt.operationId;onSaved?.();}},[state.receipt,onSaved]);
 useEffect(()=>{if(state.retryAt<=Date.now()) return;setClock(Date.now());const timer=window.setInterval(()=>{setClock(Date.now());if(Date.now()>=state.retryAt)window.clearInterval(timer);},1000);return()=>window.clearInterval(timer);},[state.retryAt]);
 useEffect(()=>{
  const leave=(event:BeforeUnloadEvent)=>{if(dirty||pending||reviewing){event.preventDefault();event.returnValue="";}};
  const navigate=(event:MouseEvent)=>{if(!(event.target instanceof Element)||!event.target.closest("a[href]")) return;
   if(pending||reviewing||(dirty&&!window.confirm("Discard the unsaved evaluation checklist and leave this Student?"))){event.preventDefault();event.stopPropagation();}};
  window.addEventListener("beforeunload",leave);document.addEventListener("click",navigate,true);
  return()=>{window.removeEventListener("beforeunload",leave);document.removeEventListener("click",navigate,true);};
 },[dirty,pending,reviewing]);
 useEffect(()=>{if(state.review){opener.current=document.activeElement as HTMLElement;dialog.current?.showModal();cancel.current?.focus();}else dialog.current?.close();},[state.review]);
 return <section className="module-stack module-checklist" aria-labelledby="module-checklist-heading">
  <h3 id="module-checklist-heading">Module evaluation checklist</h3>
  <p className="muted">Modules 1 and 2 require ten recorded Present sessions for that module, including attended make-ups. Previously assessed sessions are excluded.</p>
  <AdminProgress label={booting ? "Checking Admin session…" : state.busy ? pending ? "Checking or saving the original evaluation…" : "Loading evaluation eligibility…" : ""}/>
  {(bootError||state.denied)&&<div className="notice error" role="alert">Admin evaluation access is unavailable. Private editor data has been cleared.
   <button className="secondary" disabled={booting||state.busy} onClick={()=>setAttempt(value=>value+1)}>Reload Admin evaluation access</button></div>}
  {state.error&&<p className="notice error" role="alert">{state.error}</p>}
  {state.notice&&<p className="notice" role="status">{state.notice}</p>}
  {seconds>0&&<p role="status">Retry available in {seconds} seconds. Your original input is kept.</p>}
  {state.stale&&state.page&&<p className="notice">Showing last loaded eligibility. Discard unsaved input if needed, then reload before another decision.</p>}
  {pending&&<div className="module-record" role="status"><h4>Check the original evaluation</h4><p>The result is uncertain. Keep this page open and check the original operation before another change.</p>
   <div className="module-actions"><button disabled={locked} onClick={()=>{void controller.recover();}}>Check original result</button>
    {state.canRetry&&<button className="secondary" disabled={locked} onClick={()=>{void controller.retryOriginal();}}>Retry original evaluation</button>}</div></div>}
  {state.page&&!bootError&&!state.denied&&<>
   {!state.page.eligibleStudent&&<p className="notice">This Student is not currently eligible for a Newly White Belt module evaluation. Recorded history remains available below.</p>}
   <fieldset disabled={locked||pending||reviewing||state.stale||!state.page.eligibleStudent}>
    <legend>Record a module evaluation</legend>
    <label>Module<select value={state.module} disabled={dirty} onChange={event=>controller.chooseModule(event.target.value==="2" ? 2 : 1)}>
      <option value={1}>Module 1</option><option value={2}>Module 2</option></select></label>
    <p role="status">Qualifying Present sessions available: {source?.qualifyingPresentSessions??0}/10 · Recorded checklist attempts: {source?.version??0}</p>
    {!source?.canRecord&&<p className="muted">Ten unused qualifying Present sessions are required before recording another evaluation.</p>}
    <fieldset disabled={!source?.canRecord}><legend>Evaluation checklist</legend>
     {criteria.map(item=><label key={item.id} className="module-criterion"><input type="checkbox" checked={state.checked.includes(item.id)}
       onChange={event=>controller.check(item.id,event.target.checked)}/><span>{item.label}</span></label>)}
     <p>Demonstrated criteria: {state.checked.length}/{criteria.length}</p>
     <progress max={criteria.length} value={state.checked.length} aria-label="Demonstrated criteria"/>
     <p className="muted">The assessor chooses the result explicitly; the checklist count does not calculate a pass.</p>
     <label>Assessor’s result (required)<select value={state.result} onChange={event=>{const value=event.target.value;if(value===""||value==="Passed"||value==="Needs improvement") controller.result(value);}}>
      <option value="">Choose a result</option><option value="Passed">Passed</option><option value="Needs improvement">Needs improvement</option></select></label>
     <label>Assessor’s remarks (optional)<textarea maxLength={1000} rows={4} value={state.remarks} onChange={event=>controller.remarks(event.target.value)}/></label>
     <p className="muted">{state.remarks.length}/1000 characters. The Student will see these remarks with their saved result.</p>
     {state.result&&<p className="notice">{moduleEvaluationGuidance(state.module,state.result).recommendation}</p>}
     <button type="button" disabled={!state.result} onClick={()=>controller.review()}>Review evaluation result</button>
    </fieldset>
   </fieldset>
   <div className="module-actions"><button className="secondary" disabled={locked||pending||reviewing||dirty} onClick={()=>{void controller.load();}}>Reload evaluation eligibility</button>
    <button className="secondary" disabled={locked||pending||reviewing||!dirty} onClick={()=>controller.discard()}>Discard evaluation input</button></div>
   <h4>Saved evaluation results</h4>{state.page.items.length===0&&<p>No module checklist results have been recorded for this Student.</p>}
   {state.page.items.map(item=><article key={item.id} className="module-record"><h4>Module {item.module} · {item.result} · Attempt {item.attempt}</h4>
    <p>{time(item.recordedAt)} (Manila)</p><p>{item.guidance.recommendation}</p><p className="module-note">{item.remarks??"No additional remarks recorded."}</p>
    <details><summary>Saved checklist · {item.demonstratedCriterionIds.length}/{item.checklist.length} demonstrated</summary>
     <ul>{item.checklist.map(criterion=><li key={criterion.id}>{criterion.label} — {item.demonstratedCriterionIds.includes(criterion.id) ? "Demonstrated" : "Not demonstrated"}</li>)}</ul></details>
   </article>)}
   {state.page.nextCursor&&<button className="secondary" disabled={locked||pending||reviewing||dirty} onClick={()=>{void controller.load(true);}}>Load earlier evaluation results</button>}
  </>}
  {!state.page&&!booting&&!bootError&&!state.denied&&<button className="secondary" disabled={locked||pending} onClick={()=>{void controller.load();}}>Retry evaluation eligibility</button>}
  <dialog ref={dialog} aria-labelledby="checklist-confirm-heading" onCancel={event=>{if(state.busy)event.preventDefault();else controller.cancel();}}
   onClose={()=>{controller.cancel();if(opener.current?.isConnected)opener.current.focus();}}>
   <div className="module-stack"><h2 id="checklist-confirm-heading">Record this evaluation result?</h2>
    <p>{studentName} · Module {state.review?.body.module} · {state.review?.body.result}</p>
    <p>Demonstrated criteria: {state.review?.body.demonstratedCriterionIds.length}/{state.review ? MODULE_EVALUATION_CHECKLISTS[state.review.body.module].length : 0}</p>
    <p className="module-note">{state.review?.body.remarks??"No additional remarks."}</p>
    <p>The result, checklist and remarks will be saved and a Student notification recorded. Either result completes this assessed stage and unlocks the next module. A repeat recommendation remains advisory. No additional session is deducted and no belt is awarded.</p>
    <div className="module-actions"><button ref={cancel} className="secondary" disabled={state.busy} onClick={()=>controller.cancel()}>Go back</button>
     <button disabled={locked} onClick={()=>{void controller.confirm();}}>Record evaluation result</button></div>
   </div>
  </dialog>
 </section>;
}
