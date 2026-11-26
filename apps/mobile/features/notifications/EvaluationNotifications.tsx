import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, ActivityIndicator, Text, View } from "react-native";
import { useRouter,useFocusEffect } from "expo-router";
import { OutlineButton } from "../../components/OutlineButton";
import { RegistrationColors as Palette } from "../../constants/theme";
import { scheduleDate } from "../../lib/schedule-api";
import type { EvaluationSnapshot } from "../../lib/evaluation-changes-api";
import { createEvaluationChangeState } from "./evaluation-change-state";
import { NotificationCard, notificationStyles as styles } from "./NotificationCards";
import { useNotificationBadge } from "./NotificationBadgeProvider";
import { newestNotification } from "./unread-state";
const details=(row:EvaluationSnapshot)=>`${new Date(row.startsAt).toLocaleString("en-PH",{timeZone:"Asia/Manila",hour12:true})} – ${new Date(row.endsAt).toLocaleString("en-PH",{timeZone:"Asia/Manila",hour12:true})} · ${row.coachName} · ${row.areaName}`;
/** Own immutable evaluation feed using approved notification cards; history does not mark the Notifications tab viewed.
 * @param props Verified account, history presentation and explicit refresh generation.
 * @returns Recorded before/after/reason, independent error/empty/paging states and current Schedule links. No polling or delivery claims.
 */
export function EvaluationNotifications({userId,history=false,refreshToken=0}:{userId:string;history?:boolean;refreshToken?:number}) {
  const router=useRouter(); const {viewed}=useNotificationBadge(); const controller=useMemo(()=>createEvaluationChangeState(),[userId]);
  const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);
  const [now,setNow]=useState(Date.now()); const lastRefresh=useRef(refreshToken);
  useEffect(()=>{controller.setAccount(userId);void controller.load();return()=>controller.setAccount(null);},[controller,userId]);
  useEffect(()=>{if(lastRefresh.current===refreshToken)return;lastRefresh.current=refreshToken;void controller.load(true);},[controller,refreshToken]);
  useEffect(()=>{if(state.error)AccessibilityInfo.announceForAccessibility(state.error);},[state.error]);
  useFocusEffect(React.useCallback(()=>{if(!history && state.page && !state.error && !state.busy)viewed("Evaluation",newestNotification(state.page.items));},[history,state,viewed]));
  useEffect(()=>{if(!state.retryAt)return;setNow(Date.now());const timer=setInterval(()=>{setNow(Date.now());if(Date.now()>=state.retryAt)clearInterval(timer);},1000);return()=>clearInterval(timer);},[state.retryAt]);
  const seconds=Math.max(0,Math.ceil((state.retryAt-now)/1000)); const locked=state.busy || seconds>0;
  return <View><Text style={styles.section} accessibilityRole="header">{history ? "EVALUATION HISTORY" : "MODULE 3 EVALUATION UPDATES"}</Text>
    {state.busy && <View style={styles.card} accessibilityLiveRegion="polite"><ActivityIndicator color={Palette.forest}/><Text style={styles.body}>Loading evaluation updates…</Text></View>}
    {state.error && <View style={[styles.card,styles.error]} accessibilityLiveRegion="polite"><Text style={styles.heading}>Could not load evaluation updates</Text><Text style={styles.body}>{state.error}</Text>{state.page && <Text style={styles.body}>Showing previously loaded notices.</Text>}</View>}
    {!state.busy && !state.error && state.page?.items.length===0 && <View style={styles.card}><Text style={styles.heading}>No evaluation updates yet</Text><Text style={styles.body}>Published evaluation assignments and changes will appear here.</Text></View>}
    {state.page?.items.map(item=><NotificationCard key={item.id} title={item.kind==="Assigned" ? "Evaluation scheduled" : item.kind==="Changed" ? "Evaluation changed" : item.kind==="Removed" ? "Removed from evaluation" : "Evaluation cancelled"}
      createdAt={item.createdAt} icon={item.kind==="Cancelled" || item.kind==="Removed" ? "close-circle-outline" : "calendar-outline"} rejected={item.kind==="Cancelled" || item.kind==="Removed"}
      action="View current schedule" onPress={()=>router.replace({pathname:"/schedule",params:{date:scheduleDate((item.kind==="Removed" && item.before ? item.before : item.after).startsAt)}})}>
      <Text style={styles.detail}>Module 3 · Evaluation and Belt Promotion</Text>
      {item.before && <Text style={styles.body}>Previously: {details(item.before)}</Text>}
      {item.kind!=="Removed" && <Text style={styles.body}>{item.kind==="Cancelled" ? "Cancelled: " : item.before ? "Updated: " : ""}{details(item.after)}</Text>}
      {item.kind==="Removed" && <Text style={styles.body}>You are no longer assigned to this evaluation. Open Schedule for your current bookings.</Text>}
      {item.reason && <Text style={styles.body}>Reason: {item.reason}</Text>}
    </NotificationCard>)}
    <OutlineButton label={seconds ? `Retry evaluation updates in ${seconds}s` : state.error ? "Retry evaluation updates" : "Refresh evaluation updates"} disabled={locked} onPress={()=>{void controller.load(true);}}/>
    {state.page?.nextCursor && <OutlineButton label="Load older evaluation updates" disabled={locked} onPress={()=>{void controller.load(true,true);}}/>}
  </View>;
}
