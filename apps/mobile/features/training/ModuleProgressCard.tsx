import {modulePathCompletion} from "./module-path-completion";
import type { Module3Attempt, YellowBeltPromotion } from "@oak/shared";
import { api } from "../../lib/api";
import React,{useEffect,useMemo,useState,useSyncExternalStore} from "react";
import { ActivityIndicator,StyleSheet,Text,View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { RegistrationColors as P,Colors,Typography,Spacing,BorderRadius } from "../../constants/theme";
import { OutlineButton } from "../../components/OutlineButton";
import { moduleProgressApi } from "../../lib/module-progress-api";
import { createOwnModuleState } from "./module-progress-state";
import { BeltEvaluationApplication } from "./BeltEvaluationApplication";
const names=["Introduction and Basic Fundamentals","Taekwondo Principles and Training Development"];
const time=(date:string)=>new Date(date).toLocaleString("en-PH",{timeZone:"Asia/Manila",year:"numeric",month:"short",day:"numeric",hour:"numeric",minute:"2-digit",hour12:true});
/** Approved module learning-path cards backed by own recorded assessments. Module 3 shows only the current Student’s recorded evaluation and promotion. */
export function ModuleProgressCard({userId,refreshToken=0,showEmpty=false,showApplication=false,refreshFromScreen=false,historical=false,onHistoryChange,onProceedRegular,title,compact=false}:{userId:string;title?:string;compact?:boolean;refreshToken?:number;showEmpty?:boolean;showApplication?:boolean;refreshFromScreen?:boolean;historical?:boolean;onHistoryChange?:(hasHistory:boolean)=>void;onProceedRegular?:()=>void}):React.JSX.Element|null{
 const [evaluation,setEvaluation]=useState<{studentId:string;eligible:boolean;latestAttempt:Module3Attempt|null;promotion:YellowBeltPromotion|null}|null>(null);
 const [evaluationError,setEvaluationError]=useState(false);
 const [retry,setRetry]=useState(0);
 const controller=useMemo(()=>createOwnModuleState(moduleProgressApi.read),[userId]);
 const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);const [clock,setClock]=useState(Date.now());
 useEffect(()=>{controller.setAccount(userId);void controller.load();return()=>controller.setAccount(null);},[controller,userId]);
 useEffect(()=>{if(refreshToken>0)void controller.load(true);},[controller,refreshToken]);
 useEffect(()=>{if(state.retryAt<=Date.now())return;setClock(Date.now());const timer=setInterval(()=>setClock(Date.now()),1000);return()=>clearInterval(timer);},[state.retryAt]);
 const hasModules=!!state.page?.modules.length;
 useEffect(()=>{onHistoryChange?.(hasModules);},[hasModules,onHistoryChange]);
 useEffect(()=>{
  if(!hasModules)return;
  let active=true;
  setEvaluationError(false);
  void api.request("/student/training/module-3","GET").then(raw=>{
   const value=raw as typeof evaluation;
   if(!active)return;
   if(value?.studentId.toLowerCase()!==userId.toLowerCase())throw new Error("Unexpected Student");
   setEvaluation(value);
  }).catch(()=>{if(active){setEvaluation(null);setEvaluationError(true);}});
  return()=>{active=false;};
 },[hasModules,userId,refreshToken,retry]);
 const ownEvaluation=evaluation?.studentId.toLowerCase()===userId.toLowerCase()?evaluation:null;
 const completion=modulePathCompletion(state.page?.modules,ownEvaluation);
 const wait=Math.max(0,Math.ceil((state.retryAt-clock)/1000));
 if(state.loaded&&!state.error&&state.page?.modules.length===0){
  return showEmpty?<View style={s.card}><Text style={s.title} accessibilityRole="header">Module progress</Text><Text style={s.body}>No module records for this account.</Text></View>:null;
 }
 return <View style={s.card}>
  <Text style={s.title} accessibilityRole="header">{title??(historical?"Module history":"Module progress")}</Text>
  {!state.loaded&&<View accessibilityLiveRegion="polite"><ActivityIndicator color={P.forest}/><Text style={s.body}>Loading your module progress…</Text></View>}
  {state.error&&<View accessibilityLiveRegion="polite"><Text style={s.error}>{state.error}</Text>{state.page&&<Text style={s.body}>Showing last loaded progress.</Text>}</View>}
  {state.page&&state.page.modules.length>0&&<>
   <Text style={s.body}>{historical?"Recorded Newly White Belt assessments · Your current package is shown below.":"Newly White Belt · Group Classes"}</Text><Text style={s.subtitle}>{historical?"Recorded module assessments":"Recommended learning path"}</Text>
   {state.page.modules.map(row=>{const complete=row.state==="Completed",locked=row.module===2&&state.page?.modules[0]?.state!=="Completed";
    return <View key={row.module} style={[s.module,complete&&s.completed]}>
     <View style={s.heading}><Ionicons name={complete?"checkmark-circle":locked?"lock-closed-outline":"ellipse-outline"} size={22} color={P.forest}/>
      <Text style={s.subtitle}>Module {row.module}</Text><View style={[s.badge,complete&&s.badgeComplete]}><Text style={s.badgeText}>{complete?"Completed":locked?"Locked":row.module===2?"Not completed":"In progress"}</Text></View></View>
     <Text style={s.body}>{names[row.module-1]}</Text>
     {complete&&row.completedAt?<Text style={s.caption}>Academy assessment recorded {time(row.completedAt)} (Manila).</Text>:<Text style={s.caption}>{locked?"Complete Module 1 before Module 2 training.":"Completion is recorded by the academy after assessment."}</Text>}
    </View>;
   })}
   <View style={[s.module,completion.module3Completed&&s.completed]}>
    <View style={s.heading}><Ionicons name={completion.module3Completed?"checkmark-circle":"ellipse-outline"} size={22} color={P.forest}/>
      <Text style={s.subtitle}>Module 3</Text>{completion.module3Completed&&<View style={[s.badge,s.badgeComplete]}><Text style={s.badgeText}>Completed</Text></View>}</View>
    <Text style={s.body}>Evaluation and Belt Promotion</Text>
    <View accessibilityLiveRegion="polite">
     {evaluationError ? <><Text style={s.error}>Couldn’t load your evaluation status.</Text>
      <OutlineButton label="Retry evaluation status" onPress={()=>setRetry(value=>value+1)}/></>
     : !ownEvaluation ? <Text style={s.caption}>Loading evaluation status…</Text>
     : ownEvaluation.promotion ? <><Text style={s.subtitle}>Promoted to Yellow Belt</Text>
      <Text style={s.caption}>{time(ownEvaluation.promotion.promotedAt)} (Manila)</Text></>
     : ownEvaluation.latestAttempt?.result === "Passed" ? <><Text style={s.body}>Evaluation passed. Module 3 completed.</Text><Text style={s.caption}>Your belt promotion is recorded separately by the academy.</Text></>
   : ownEvaluation.latestAttempt ? <Text style={s.body}>The latest evaluation needs improvement. Open your saved result for feedback and next-step choices.</Text>
     : <Text style={s.body}>{ownEvaluation.eligible?"Eligible for belt evaluation.":"Complete Modules 1 and 2 to become eligible."}</Text>}
     {showApplication && ownEvaluation?.eligible && <BeltEvaluationApplication refreshToken={refreshToken} />}
    </View>
   </View>
   {completion.allModulesCompleted&&<View style={[s.module,s.completed]} accessibilityLiveRegion="polite">
    <Text style={s.subtitle}>Modules 1–3 completed</Text>
    <Text style={s.body}>You have completed the Newly White Belt modules. You can choose Regular or Elite Training.</Text>
    {!historical&&onProceedRegular&&<OutlineButton label="Proceed to Regular Training" disabled={state.stale||state.busy||!!state.error||evaluationError}
      onPress={onProceedRegular}/>}
    <Text style={s.caption}>Choose your next training format. Package eligibility, enrollment and payment are checked separately.</Text>
   </View>}
   {!compact&&<>
   <Text style={s.subtitle} accessibilityRole="header">Progress history</Text>
   {state.page.history.length===0&&<Text style={s.body}>No assessment decisions recorded yet.</Text>}
   {state.page.history.map(row=><View style={s.history} key={row.id}><Text style={s.body}>Module {row.module} · {row.action==="COMPLETE"?"Completed":"Completion reversed"}</Text><Text style={s.caption}>{time(row.recordedAt)} (Manila)</Text></View>)}
   {state.page.nextCursor&&<OutlineButton label="Load earlier progress" disabled={state.busy||wait>0||state.stale} onPress={()=>{void controller.load(true,true);}}/>}
   </>}
  </>}
  {(state.error||(state.loaded&&!refreshFromScreen))&&<OutlineButton label={state.busy?"Refreshing progress…":wait>0?`Retry in ${wait}s`:state.error?"Retry module progress":"Refresh module progress"} disabled={state.busy||wait>0} onPress={()=>{void controller.load(true);}}/>}
 </View>;
}
const s=StyleSheet.create({card:{backgroundColor:P.card,borderRadius:BorderRadius.card,padding:Spacing.lg,gap:Spacing.md,marginBottom:Spacing.base,borderWidth:1,borderColor:P.divider},
 title:{fontWeight:Typography.fontWeight.bold,fontSize:20,color:P.navy},subtitle:{fontWeight:Typography.fontWeight.semibold,fontSize:16,color:P.navy,flexShrink:1},
 body:{fontWeight:Typography.fontWeight.regular,fontSize:14,lineHeight:22,color:P.navy},caption:{fontWeight:Typography.fontWeight.regular,fontSize:12,lineHeight:19,color:Colors.textSecondary},
 module:{padding:Spacing.md,borderWidth:1,borderColor:P.divider,borderRadius:BorderRadius.input,gap:Spacing.sm},completed:{borderColor:P.forest},
 heading:{flexDirection:"row",flexWrap:"wrap",alignItems:"center",gap:Spacing.sm},badge:{backgroundColor:P.warningSurface,paddingHorizontal:Spacing.sm,paddingVertical:4,borderRadius:99},
 badgeComplete:{backgroundColor:P.successSurface},badgeText:{fontWeight:Typography.fontWeight.semibold,fontSize:12,color:P.forest},history:{borderTopWidth:1,borderTopColor:P.divider,paddingTop:Spacing.sm},
 error:{fontWeight:Typography.fontWeight.regular,fontSize:14,lineHeight:22,color:P.error}});
