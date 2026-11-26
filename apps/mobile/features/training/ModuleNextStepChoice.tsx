import React,{useEffect,useMemo,useRef,useState,useSyncExternalStore} from "react";
import {ActivityIndicator,StyleSheet,Text,View} from "react-native";
import type {OwnModuleChecklistResult} from "@oak/shared";
import {PrimaryButton} from "../../components/PrimaryButton";
import {OutlineButton} from "../../components/OutlineButton";
import {RegistrationColors as Palette,Spacing} from "../../constants/theme";
import {notificationStyles as shared} from "../notifications/NotificationCards";
import {createModuleNextStepState} from "./module-next-step-state";

/** Show an own module preference with explicit confirmation and original-save recovery.
 * @param props Own saved assessment and parent close-lock callback.
 * @returns Reference-derived choice cards; saves only a preference, never enrollment or payment.
 * @remarks Context loss clears private state; transport failures offer safe recovery.
 */
export function ModuleNextStepChoice({userId,result,onLockChange,onPreferenceSaved,proceedOnly=false}:{userId:string;result:OwnModuleChecklistResult;onLockChange:(locked:boolean)=>void;onPreferenceSaved?:(()=>void)|undefined;proceedOnly?:boolean}){
 const controller=useMemo(()=>createModuleNextStepState(),[userId,result.id]);
 const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);
 const [now,setNow]=useState(Date.now());
 const notified=useRef<string|null>(null);
 useEffect(()=>{
  const operation=state.current?.choice?.operationId;
  if((state.notice||(proceedOnly&&state.current?.choice?.choice==="proceed"))&&operation&&operation!==notified.current){notified.current=operation;onPreferenceSaved?.();}
 },[state.current?.choice?.operationId,state.current?.choice?.choice,state.notice,onPreferenceSaved,proceedOnly]);
 useEffect(()=>{controller.setContext(userId,result.id);void controller.load();return()=>controller.setContext(null,null);},[controller,userId,result.id]);
 useEffect(()=>{onLockChange(!!state.review||!!state.pending);return()=>onLockChange(false);},[state.review,state.pending,onLockChange]);
 useEffect(()=>{if(!state.retryAt)return;const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[state.retryAt]);
 const seconds=Math.max(0,Math.ceil((state.retryAt-now)/1000)),disabled=state.busy||seconds>0||state.denied;
 const label=(choice:"proceed"|"repeat")=>choice==="proceed" ? `Proceed to ${result.guidance.proceedTo}` : `Repeat Module ${result.module}`;
 return <View style={[shared.card,styles.stack]}>
  <Text style={shared.heading}>Choose your next step</Text>
  <Text style={shared.body}>{proceedOnly?"Confirm that you want to leave the completed module pathway. Enrollment and payment are separate.":"Either option is available after reviewing your result. This saves your preference; enrollment and payment are separate."}</Text>
  {state.busy&&<ActivityIndicator color={Palette.forest} accessibilityLabel="Checking next-step preference"/>}
  {state.error&&<Text style={shared.body} accessibilityLiveRegion="polite">{state.error}</Text>}
  {state.notice&&<Text style={shared.detail} accessibilityLiveRegion="polite">{state.notice}</Text>}
  {seconds>0&&<Text style={shared.body}>Try again in {seconds}s.</Text>}
  {state.current?.choice&&<Text style={shared.detail}>Saved preference: {label(state.current.choice.choice)} · Revision {state.current.version}</Text>}
  {state.pending ? <View style={styles.stack}>
   <Text style={shared.body}>Check the original save before choosing again.</Text>
   <OutlineButton label="Check original result" disabled={disabled} onPress={()=>{void controller.recover();}}/>
   {state.canRetry&&<OutlineButton label="Retry original choice" disabled={disabled} onPress={()=>{void controller.retryOriginal();}}/>}
  </View> : state.review ? <View style={styles.stack}>
   <Text style={shared.detail}>Confirm preference: {label(state.review.choice)}?</Text>
   <PrimaryButton label="Confirm preference" variant="forest" disabled={disabled} onPress={()=>{void controller.confirm();}}/>
   <OutlineButton label="Cancel" disabled={state.busy} onPress={()=>controller.cancel()}/>
  </View> : <View style={styles.stack}>
   {state.current&&!state.stale&&!state.current.canChoose&&<Text style={shared.body}>This historical result cannot receive a new choice. Open your latest result or refresh your training progress.</Text>}
   {(proceedOnly ? (["proceed"] as const) : (["proceed","repeat"] as const)).map(choice=><OutlineButton key={choice} label={label(choice)}
    disabled={disabled||state.stale||!state.current?.canChoose||state.current.choice?.choice===choice} onPress={()=>{controller.review(choice);}}/>)}
   <OutlineButton label={state.error ? "Retry next-step preference" : "Refresh next-step preference"} disabled={disabled} onPress={()=>{void controller.load(true);}}/>
  </View>}
 </View>;
}
const styles=StyleSheet.create({stack:{gap:Spacing.base}});
