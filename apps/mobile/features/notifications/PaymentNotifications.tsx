import React, { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Alert, Image, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import {useFocusEffect} from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { RegistrationColors as Palette, Typography, Spacing } from "../../constants/theme";
import { BottomNav } from "../../components/BottomNav";
import { createOutcomeState } from "./outcome-state";
import { createScheduleChangeState } from "./schedule-change-state";
import { notificationCategories, type NotificationCategory } from "./notification-presentation";
import { TrialResultNotification, useTrialResult } from "./TrialResultNotification";
import { AttendanceNotifications } from "./AttendanceNotifications";
import { EvaluationNotifications } from "./EvaluationNotifications";
import { BeltNotificationFeed,PaymentNotificationFeed, ScheduleNotificationFeed } from "./NotificationFeeds";
import {useBeltRecord} from "../profile/useBeltRecord";
import {initialBeltNotifications} from "../../lib/belts-api";
import { useNotificationBadge } from "./NotificationBadgeProvider";
import { newestNotification } from "./unread-state";
import {ModuleChecklistResults} from "../training/ModuleChecklistResults";
import { categoryOutcomes } from "./notification-presentation";

/**
 * Render the protected five-category Notifications flow from notifications.png.
 * @param userId Verified Student identity; the route keys this screen by account.
 * @returns Training/Payment/Schedule feeds, recorded Attendance decisions, and shared bottom navigation.
 * @remarks Both independent controllers stay mounted across category switches; sign-out clears memory.
 * Viewed categories update only device-local timestamp markers for the shared notification dot.
 */
export function PaymentNotifications({ userId }: { userId: string }): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const trialResult = useTrialResult(userId);
  const { viewed,tabs:unreadTabs } = useNotificationBadge();
  const outcomes = useMemo(() => createOutcomeState(), [userId]); const schedule = useMemo(() => createScheduleChangeState(), [userId]);
  const paymentState = useSyncExternalStore(outcomes.subscribe, outcomes.getSnapshot, outcomes.getSnapshot);
  const scheduleState = useSyncExternalStore(schedule.subscribe, schedule.getSnapshot, schedule.getSnapshot);
  const [category, setCategory] = useState<NotificationCategory>("Training"); const [now, setNow] = useState(Date.now());
  const [evaluationRefresh,setEvaluationRefresh]=useState(0);
  const [hasChecklistResults,setHasChecklistResults]=useState(false);
  const belt=useBeltRecord(userId);
  useFocusEffect(React.useCallback(()=>{
    if(category==="Training" && belt.record && !belt.busy && !belt.error) viewed("Belt",newestNotification(initialBeltNotifications(belt.record)));
  },[category,belt.record,belt.busy,belt.error,viewed]));
  useFocusEffect(React.useCallback(() => {
    if ((category === "Training" || category === "Payment") && paymentState.page && !paymentState.error && !paymentState.busy) {
      viewed(category, newestNotification(categoryOutcomes(paymentState.page.items, category)));
    } else if (category === "Schedule" && scheduleState.page && !scheduleState.error && !scheduleState.busy) {
      viewed(category, newestNotification(scheduleState.page.items));
    } else if (category === "Assessment" && trialResult.assessment && !trialResult.error && !trialResult.busy) {
      viewed(category, newestNotification([{ createdAt: trialResult.assessment.approvedAt }]));
    }
  }, [category, paymentState, scheduleState, trialResult.assessment, trialResult.error, trialResult.busy, viewed]));
  const scroll = React.useRef<React.ElementRef<typeof ScrollView>>(null);
  const tabs = React.useRef<React.ElementRef<typeof ScrollView>>(null);
  const tabPositions = React.useRef<Partial<Record<NotificationCategory, number>>>({});
  useEffect(() => { outcomes.setAccount(userId); schedule.setAccount(userId); void outcomes.load(); void schedule.load();
    return () => { outcomes.setAccount(null); schedule.setAccount(null); }; }, [outcomes, schedule, userId]);
  const active = category === "Schedule" ? scheduleState : paymentState;
  const live = category !== "Attendance"; const seconds = Math.max(0, Math.ceil((active.retryAt - now) / 1000));
  const cooling = seconds > 0 || (category==="Training" && now<belt.retryAt);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), cooling ? 1000 : 60_000); return () => clearInterval(timer); }, [cooling]);
  useEffect(() => { if (live && category !== "Assessment" && active.error) AccessibilityInfo.announceForAccessibility(active.error); }, [live, category, active.error]);
  const refreshing = category === "Assessment" ? trialResult.busy : (active.busy && !!active.page) || (category==="Training" && belt.busy && !!belt.record);
  const canRefresh = category === "Assessment" ? !trialResult.busy : !active.busy && !cooling && (category!=="Training" || !belt.busy);
  const refresh = () => {
    if (!live || !canRefresh) return;
    if (category === "Assessment") void trialResult.load();
    else if (category === "Schedule") { void schedule.load(true); setEvaluationRefresh(value=>value+1); }
    else {void outcomes.load(true);if(category==="Training"){void belt.load();setEvaluationRefresh(value=>value+1);}}
  };
  return <View style={[styles.root, { paddingTop: insets.top }]}><StatusBar style="dark" />
    <View style={styles.header}><Text style={styles.title} accessibilityRole="header"
      accessibilityActions={live ? [{ name: "refresh", label: "Refresh notifications" }] : []}
      onAccessibilityAction={event => { if (event.nativeEvent.actionName === "refresh") refresh(); }}>Notifications</Text>
      <Image source={require("../../assets/images/logo.png")} style={styles.logo} resizeMode="contain" accessibilityLabel="Oak Sports Academy crest" /></View>
    <View><ScrollView ref={tabs} horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabs}>
      {notificationCategories.map(value => <Pressable key={value} accessibilityRole="tab" accessibilityState={{ selected: category === value }}
        onLayout={event => { tabPositions.current[value] = event.nativeEvent.layout.x; }}
        accessibilityLabel={`${value} notifications${unreadTabs[value] ? ", unread updates" : ""}`} onPress={() => { setCategory(value); setNow(Date.now()); scroll.current?.scrollTo({ y: 0, animated: false }); tabs.current?.scrollTo({ x: Math.max(0, (tabPositions.current[value] ?? 0) - Spacing.screenPadding), animated: false }); AccessibilityInfo.announceForAccessibility(`${value} notifications selected.`); }}
        style={({ pressed }) => [styles.tab, category === value && styles.selected, pressed && styles.pressed]}>
        <View style={styles.tabLabel}><Text style={[styles.tabText, category === value && styles.selectedText]}>{value}</Text>
          {unreadTabs[value]&&<View style={styles.unreadDot} accessible={false}/>}</View>
      </Pressable>)}
    </ScrollView></View>
    {category === "Attendance" ? <View style={{ flex: 1, paddingHorizontal: Spacing.screenPadding }}><AttendanceNotifications userId={userId} /></View> : <ScrollView ref={scroll} contentContainerStyle={styles.content} refreshControl={live ? <RefreshControl refreshing={refreshing}
      onRefresh={refresh} enabled={canRefresh} tintColor={Palette.forest} colors={[Palette.forest]} /> : undefined}>
      {category === "Assessment" && <TrialResultNotification state={trialResult} now={now} />}
      {category==="Training" && <BeltNotificationFeed state={belt} now={now} load={belt.load} />}
      {category==="Training" && <ModuleChecklistResults userId={userId} notifications refreshToken={evaluationRefresh} onResultsChange={setHasChecklistResults}/>}
      {(category === "Training" || category === "Payment") && <PaymentNotificationFeed state={paymentState} category={category} now={now} load={outcomes.load}
        hasOtherUpdates={category==="Training" && (!!belt.record?.initialWhiteBelt||hasChecklistResults)} />}
      {category === "Schedule" && <><ScheduleNotificationFeed state={scheduleState} now={now} load={schedule.load} /><EvaluationNotifications userId={userId} refreshToken={evaluationRefresh}/></>}
    </ScrollView>}
    <BottomNav activeTab="notifications" onUnavailableSelection={() => Alert.alert("Section unavailable", "Continue using Home, Training, Schedule or Notifications.")} />
  </View>;
}
const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: Palette.page }, header: { paddingHorizontal: Spacing.screenPadding, paddingVertical: Spacing.base, flexDirection: "row", alignItems: "center", gap: Spacing.md },
  title: { flex: 1, color: Palette.navy, fontSize: Typography.fontSize.xxl, fontWeight: "700" }, logo: { width: 30, height: 34 },
  tabs: { paddingHorizontal: Spacing.screenPadding, gap: Spacing.sm, paddingBottom: Spacing.sm, alignItems: "center" },
  tab: { minHeight: 44, borderRadius: 999, borderWidth: 1, borderColor: Palette.divider, backgroundColor: Palette.card, paddingHorizontal: Spacing.base, paddingVertical: Spacing.md, justifyContent: "center" },
  selected: { backgroundColor: Palette.forest, borderColor: Palette.forest }, tabText: { fontSize: Typography.fontSize.xs, fontWeight: "700", color: Palette.navy }, selectedText: { color: Palette.card },
  tabLabel:{flexDirection:"row",alignItems:"center",gap:Spacing.sm},
  unreadDot:{width:8,height:8,borderRadius:4,backgroundColor:Palette.gold,borderWidth:1,borderColor:Palette.goldDeep},
  content: { paddingHorizontal: Spacing.screenPadding, paddingBottom: Spacing.xxl, flexGrow: 1 }, pressed: { opacity: 0.65 },
});
