import React,{useCallback,useEffect,useMemo,useRef,useState,useSyncExternalStore} from "react";
import {AccessibilityInfo,ActivityIndicator,Alert,Modal,ScrollView,StyleSheet,Text,View} from "react-native";
import {useFocusEffect} from "expo-router";
import {useSafeAreaInsets} from "react-native-safe-area-context";
import {Ionicons} from "@expo/vector-icons";
import {RegistrationColors as Palette,Spacing,Typography} from "../../constants/theme";
import {OutlineButton} from "../../components/OutlineButton";
import {NotificationCard,notificationStyles as shared} from "../notifications/NotificationCards";
import {useNotificationBadge} from "../notifications/NotificationBadgeProvider";
import {newestNotification} from "../notifications/unread-state";
import {createModuleChecklistState} from "./module-checklist-state";
import {ModuleNextStepChoice} from "./ModuleNextStepChoice";

/**
 * Show own saved module results and a read-only checklist from Training or its notification.
 * @param props Verified account, optional notifications mode and parent refresh marker.
 * @returns Reference-derived cards and accessible result detail with loading/empty/error/retry/history states.
 * @remarks Only a focused successfully loaded notification feed acknowledges its independent marker.
 * No recommendation changes progress, selects a package or awards a belt.
 */
export function ModuleChecklistResults({userId,notifications=false,refreshToken=0,onResultsChange,openModule3Token=0,onPreferenceSaved}:{userId:string;notifications?:boolean;refreshToken?:number;onResultsChange?:(hasResults:boolean)=>void;openModule3Token?:number;onPreferenceSaved?:()=>void}){
  const controller=useMemo(()=>createModuleChecklistState(),[userId]);
  const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);
  const [selectedId,setSelectedId]=useState<string|null>(null),[now,setNow]=useState(Date.now());
  const [choiceLocked,setChoiceLocked]=useState(false);
  const opened=useRef(0);
  useEffect(()=>{
    if(!openModule3Token||opened.current===openModule3Token||!state.page||state.busy||state.error)return;
    const latest=state.page.items.find(item=>item.module===3);
    if(latest?.result==="Passed"){opened.current=openModule3Token;setSelectedId(latest.id);}
  },[openModule3Token,state.page,state.busy,state.error]);
  const closeResult=()=>{if(choiceLocked) Alert.alert("Finish your next-step choice","Cancel the confirmation or check the original save before closing this result.");else setSelectedId(null);};
  const {viewed}=useNotificationBadge();const insets=useSafeAreaInsets();
  useFocusEffect(useCallback(()=>{
    controller.setAccount(userId);void controller.load();
    return()=>{controller.setAccount(null);setSelectedId(null);};
  },[controller,userId]));
  useEffect(()=>{if(!choiceLocked) void controller.load();},[controller,refreshToken,choiceLocked]);
  useEffect(()=>{onResultsChange?.(!!state.page?.items.length);},[state.page,onResultsChange]);
  useEffect(()=>{if(selectedId&&state.page&&!state.page.items.some(item=>item.id===selectedId)) setSelectedId(null);},[selectedId,state.page]);
  useFocusEffect(useCallback(()=>{
    if(notifications&&state.page&&!state.busy&&!state.error) viewed("Checklist",newestNotification(state.page.items.map(item=>({createdAt:item.recordedAt}))));
  },[notifications,state.page,state.busy,state.error,viewed]));
  useEffect(()=>{if(state.error) AccessibilityInfo.announceForAccessibility(state.error);},[state.error]);
  useEffect(()=>{
    if(!state.retryAt) return;setNow(Date.now());
    const timer=setInterval(()=>{setNow(Date.now());if(Date.now()>=state.retryAt) clearInterval(timer);},1000);
    return()=>clearInterval(timer);
  },[state.retryAt]);
  const seconds=Math.max(0,Math.ceil((state.retryAt-now)/1000)),locked=state.busy||seconds>0||choiceLocked;
  const selected=state.page?.studentId===userId ? state.page.items.find(item=>item.id===selectedId) : undefined;
  const count=selected?.demonstratedCriterionIds.length??0;
  return <View>
    <Text style={shared.section} accessibilityRole="header">MODULE EVALUATION RESULTS</Text>
    {state.busy&&<View style={shared.card} accessibilityLiveRegion="polite"><ActivityIndicator color={Palette.forest}/><Text style={shared.body}>Loading evaluation results…</Text></View>}
    {state.error&&<View style={[shared.card,shared.error]} accessibilityLiveRegion="polite"><Text style={shared.heading}>Could not load evaluation results</Text>
      <Text style={shared.body}>{state.error}</Text>{state.page&&<Text style={shared.body}>Showing previously loaded results.</Text>}</View>}
    {!state.busy&&!state.error&&state.page?.items.length===0&&<View style={shared.card}><Text style={shared.heading}>No module results yet</Text>
      <Text style={shared.body}>Your saved checklist, feedback and recommendation will appear here after your evaluation is recorded.</Text></View>}
    {state.page?.items.map(item=><NotificationCard key={item.id} title={`Module ${item.module} evaluation results ready`} createdAt={item.recordedAt}
      icon="checkmark-circle-outline" action="See result" onPress={()=>setSelectedId(item.id)}>
      <Text style={shared.detail}>{item.result} · Attempt {item.attempt}</Text>
      <Text style={shared.body}>{item.guidance.recommendation}</Text>
    </NotificationCard>)}
    <OutlineButton label={seconds ? `Retry results in ${seconds}s` : state.error ? "Retry evaluation results" : "Refresh evaluation results"}
      disabled={locked} onPress={()=>{void controller.load(true);}}/>
    {state.page?.nextCursor&&<OutlineButton label="Load older results" disabled={locked} onPress={()=>{void controller.load(true,true);}}/>}
    <Modal visible={!!selected} animationType="slide" onRequestClose={closeResult}>
      <View style={[styles.root,{paddingTop:insets.top,paddingLeft:insets.left,paddingRight:insets.right}]} accessibilityViewIsModal>
        <View style={styles.header}><Text style={styles.title} accessibilityRole="header">Module {selected?.module} evaluation result</Text>
          <OutlineButton label="Back to results" disabled={choiceLocked} onPress={closeResult}/></View>
        {selected&&<ScrollView contentContainerStyle={[styles.content,{paddingBottom:insets.bottom+Spacing.xl}]}>
          <View style={shared.card}><Text style={shared.heading}>{selected.result}</Text>
            <Text style={shared.body}>Attempt {selected.attempt} · {new Date(selected.recordedAt).toLocaleString("en-PH",{timeZone:"Asia/Manila",hour12:true})} (Manila)</Text>
            <Text style={shared.detail}>Demonstrated criteria: {count}/{selected.checklist.length}</Text>
            <View style={styles.track} accessibilityRole="progressbar" accessibilityLabel="Demonstrated criteria"
              accessibilityValue={{min:0,max:selected.checklist.length,now:count,text:`${count} of ${selected.checklist.length} criteria demonstrated`}}>
              <View style={[styles.progress,{width:`${count/selected.checklist.length*100}%`}]}/></View>
            <Text style={shared.body}>The assessor records your result separately from the checklist count.</Text>
          </View>
          <View style={shared.card}><Text style={shared.heading}>Evaluation checklist</Text>
            {selected.checklist.map(item=>{const demonstrated=selected.demonstratedCriterionIds.includes(item.id);return <View key={item.id} style={styles.criterion}>
              <Ionicons name={demonstrated ? "checkmark-circle" : "ellipse-outline"} size={22} color={demonstrated ? Palette.forest : Palette.progressRemaining} accessible={false}/>
              <View style={styles.flex}><Text style={shared.detail}>{item.label}</Text><Text style={shared.body}>{demonstrated ? "Demonstrated" : "Not demonstrated"}</Text></View>
            </View>;})}
          </View>
          <View style={shared.card}><Text style={shared.heading}>Assessor’s remarks</Text><Text style={shared.body}>{selected.remarks??"No additional remarks recorded."}</Text></View>
          {selected.module===3&&selected.result==="Passed"&&<View style={shared.card}>
            <Text style={shared.heading}>Modules 1–3 completed</Text><Text style={shared.body}>You passed the Module 3 evaluation. Choose Proceed to Regular Training below to save your next step.</Text>
          </View>}
          <View style={shared.card}><Text style={shared.heading}>Recommendation</Text><Text style={shared.detail}>{selected.guidance.recommendation}</Text>
            <Text style={shared.body}>You may proceed to {selected.guidance.proceedTo} or repeat Module {selected.module}. Review this recommendation when choosing your next training package.</Text>
          </View>
          <ModuleNextStepChoice userId={userId} result={selected} onLockChange={setChoiceLocked} onPreferenceSaved={onPreferenceSaved}/>
        </ScrollView>}
      </View>
    </Modal>
  </View>;
}
const styles=StyleSheet.create({
  root:{flex:1,backgroundColor:Palette.page},header:{padding:Spacing.screenPadding,gap:Spacing.md},
  title:{color:Palette.navy,fontSize:Typography.fontSize.xl,fontWeight:"700"},content:{paddingHorizontal:Spacing.screenPadding},
  track:{height:8,backgroundColor:Palette.divider,borderRadius:4,overflow:"hidden",marginVertical:Spacing.md},
  progress:{height:8,backgroundColor:Palette.forest},criterion:{flexDirection:"row",alignItems:"flex-start",gap:Spacing.md,marginTop:Spacing.md},flex:{flex:1},
});
