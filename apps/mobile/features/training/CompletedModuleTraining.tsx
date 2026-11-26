import React,{useCallback,useEffect,useMemo,useState,useSyncExternalStore} from "react";
import {ActivityIndicator,StyleSheet,Text,TouchableOpacity,View} from "react-native";
import {Ionicons} from "@expo/vector-icons";
import {RegistrationColors as P,Spacing,BorderRadius,Typography,Colors} from "../../constants/theme";
import {PrimaryButton} from "../../components/PrimaryButton";
import {OutlineButton} from "../../components/OutlineButton";
import {createModuleChecklistState} from "./module-checklist-state";
import {ModuleNextStepChoice} from "./ModuleNextStepChoice";
import {RenewalTraining} from "./RenewalTraining";

/** Completed-path format selection using own saved results; never activates a package.
 * @param props Verified Student and parent refresh callback.
 * @returns Regular/Elite cards, explicit pathway preference and guarded paid renewal.
 * @remarks Retains original-save recovery; no evaluation modal or fabricated enrollment.
 */
export function CompletedModuleTraining({userId,onPreferenceSaved,onLockChange}:{userId:string;onPreferenceSaved:()=>void;onLockChange:(locked:boolean)=>void}){
 const controller=useMemo(()=>createModuleChecklistState(),[userId]);
 const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);
 const [format,setFormat]=useState<"GROUP"|"ELITE">("GROUP"),[continueChoice,setContinueChoice]=useState(false),[ready,setReady]=useState(false);
 useEffect(()=>{controller.setAccount(userId);void controller.load();return()=>controller.setAccount(null);},[controller,userId]);
 const saved=useCallback(()=>{setReady(true);onPreferenceSaved();},[onPreferenceSaved]);
 const latest=state.page?.items[0];
 const eligible=latest?.module===3&&latest.result==="Passed"&&!state.error&&!state.busy;
 return <View style={s.stack}>
  <Text style={s.body}>Choose Regular or Elite Training.</Text>
  <View style={[s.card,s.completed]}><View style={s.row}><Ionicons name="checkmark-circle" size={22} color={P.forest}/><Text style={s.title}>Modules 1–3 · Completed</Text></View><Text style={s.body}>Modules 1–3 completed. Not available for re-enrollment.</Text></View>
  {(["GROUP","ELITE"] as const).map(value=><TouchableOpacity key={value} accessibilityRole="radio" accessibilityState={{checked:format===value,disabled:continueChoice}} disabled={continueChoice} onPress={()=>setFormat(value)} style={[s.card,format===value&&s.selected]}>
   <View style={s.row}><Ionicons name={value==="GROUP"?"people-outline":"person-outline"} size={22} color={P.forest}/><Text style={s.badge}>Available</Text></View>
   <Text style={s.title}>{value==="GROUP"?"Regular Training":"Elite Training"}</Text>
   <Text style={s.body}>{value==="GROUP"?"Group Classes":"One-on-One Private Coaching"}. Choose Kyorugi, Poomsae, or Mixed.</Text>
   <Text style={s.body}>{value==="GROUP"?"1.5 hr class":"1 hr default"} · 8 + 2 free</Text>
  </TouchableOpacity>)}
  {state.busy&&<ActivityIndicator color={P.forest} accessibilityLabel="Checking completed module result"/>}
  {state.error&&<Text style={s.body} accessibilityLiveRegion="polite">{state.error}</Text>}
  {!eligible&&!state.busy&&<><Text style={s.body}>A current passed Module 3 result is required. Refresh your training records before continuing.</Text><OutlineButton label="Refresh completion" onPress={()=>{void controller.load(true);}}/></>}
  {!continueChoice&&<PrimaryButton label="Continue" variant="gold" disabled={!eligible} onPress={()=>setContinueChoice(true)}/>}
  {continueChoice&&eligible&&latest&&!ready&&<ModuleNextStepChoice userId={userId} result={latest} proceedOnly onLockChange={onLockChange} onPreferenceSaved={saved}/>}
  {ready&&<RenewalTraining userId={userId} initialFormat={format} showBeltApplication={false} onNavigationLockChange={onLockChange}/>}
 </View>;
}
const s=StyleSheet.create({stack:{gap:Spacing.base},card:{padding:Spacing.lg,borderWidth:1,borderColor:P.divider,borderRadius:BorderRadius.card,backgroundColor:P.card,gap:Spacing.sm},completed:{backgroundColor:P.successSurface},selected:{borderColor:P.forest,borderWidth:2},row:{flexDirection:"row",justifyContent:"space-between",alignItems:"center"},title:{fontSize:16,fontWeight:Typography.fontWeight.bold,color:P.navy},body:{fontSize:14,lineHeight:22,color:Colors.textSecondary},badge:{fontSize:12,color:P.forest}});
