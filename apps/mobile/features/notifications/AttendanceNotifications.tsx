import { scheduledTrainingTitle } from "../schedule/training-presentation";
import React, { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, AppState, RefreshControl, ScrollView, Text, View } from "react-native";
import { useRouter,useFocusEffect } from "expo-router";
import { OutlineButton } from "../../components/OutlineButton";
import { RegistrationColors as Palette, Spacing } from "../../constants/theme";
import { createAttendanceNotificationState } from "./attendance-notification-state";
import { groupNotifications } from "./notification-presentation";
import { NotificationCard, NotificationEmpty, notificationStyles as styles } from "./NotificationCards";
import {useNotificationBadge} from "./NotificationBadgeProvider";
import {newestNotification} from "./unread-state";

/**
 * Show committed approval/rejection notifications using the approved Attendance card design.
 * @param userId Current verified Student, keyed by the protected parent screen.
 * @returns Bounded own cards, empty/loading/error/retry and Profile Attendance navigation.
 * @remarks Refreshes on opening, foreground and each active minute; clears account memory on unmount.
 */
export function AttendanceNotifications({ userId }: { userId: string }): React.JSX.Element {
  const router = useRouter(); const controller = useMemo(() => createAttendanceNotificationState(), [userId]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const [now, setNow] = useState(Date.now());
  const {viewed}=useNotificationBadge();
  useFocusEffect(React.useCallback(()=>{
    if(state.page&&!state.busy&&!state.error) viewed("Attendance",newestNotification(state.page.items));
  },[state.page,state.busy,state.error,viewed]));
  useEffect(() => {
    controller.setAccount(userId); void controller.load();
    const refresh = () => { setNow(Date.now()); if (AppState.currentState === "active") void controller.load(); };
    const listener = AppState.addEventListener("change", value => { if (value === "active") refresh(); });
    const timer = setInterval(refresh, 60_000);
    return () => { clearInterval(timer); listener.remove(); controller.setAccount(null); };
  }, [controller, userId]);
  const cooling = now < state.retryAt;
  useEffect(() => {
    if (!cooling) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer);
  }, [cooling]);
  const seconds = Math.max(0, Math.ceil((state.retryAt - now) / 1000));
  return <ScrollView contentContainerStyle={{ paddingBottom: Spacing.base, flexGrow: 1 }} refreshControl={<RefreshControl
    refreshing={state.busy && !!state.page} onRefresh={() => { void controller.load(true); }} enabled={!state.busy && !cooling}
    tintColor={Palette.forest} colors={[Palette.forest]} />}>
    {state.busy && !state.page && <View style={styles.card} accessibilityState={{ busy: true }} accessibilityLiveRegion="polite">
      <ActivityIndicator color={Palette.forest} /><Text style={styles.body}>Loading attendance updates…</Text></View>}
    {state.error && <View style={[styles.card, styles.error]} accessibilityLiveRegion="polite">
      <Text style={styles.heading}>Could not load attendance updates</Text><Text style={styles.body}>{state.error}</Text>
      {!!state.page && <Text style={styles.body}>Showing your last loaded updates.</Text>}
      <OutlineButton label={seconds ? `Retry in ${seconds}s` : "Retry updates"} disabled={state.busy || cooling} onPress={() => { void controller.load(true); }} />
    </View>}
    {state.page?.items.length === 0 && <NotificationEmpty title="No attendance updates yet" body="Your reason approvals and rejections will appear here after academy review." />}
    {groupNotifications(state.page?.items ?? [], now).map(group => <View key={group.title}>
      <Text accessibilityRole="header" style={styles.section}>{group.title}</Text>
      {group.items.map(item => <NotificationCard key={item.id} title={item.decision === "ApproveMedical" ? "Reason approved" : "Reason rejected"}
        createdAt={item.createdAt} icon={item.decision === "ApproveMedical" ? "checkmark-circle-outline" : "close-circle-outline"}
        rejected={item.decision === "Reject"} today={group.title === "TODAY"} action="View attendance record"
        onPress={() => router.replace("/profile/attendance")}>
        <Text style={styles.detail}>{scheduledTrainingTitle(item.trainingKind)} · {new Date(item.startsAt).toLocaleDateString("en-PH", { timeZone: "Asia/Manila", weekday: "short", month: "short", day: "numeric", year: "numeric" })}</Text>
        <Text style={styles.body}>Reviewer note: {item.reason}</Text>
        {item.historical && <Text style={styles.body}>Historical decision. Check your attendance record for the latest status.</Text>}
      </NotificationCard>)}
    </View>)}
    {state.page?.nextCursor && <OutlineButton label={state.busy ? "Loading…" : "Load older updates"} disabled={state.busy || cooling}
      onPress={() => { void controller.load(true, true); }} />}
  </ScrollView>;
}
