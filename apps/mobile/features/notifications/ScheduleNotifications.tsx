import React, { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { scheduledTrainingTitle, scheduledClassLabel } from "../schedule/training-presentation";
import { AccessibilityInfo, ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import type { OwnScheduledSession } from "@oak/shared";
import { OutlineButton } from "../../components/OutlineButton";
import { Colors, RegistrationColors as Palette, Typography, Spacing, BorderRadius } from "../../constants/theme";
import { scheduleDate } from "../../lib/schedule-api";
import { createScheduleChangeState } from "./schedule-change-state";
const details = (session: OwnScheduledSession) => `${new Date(session.startsAt).toLocaleDateString("en-PH", { timeZone: "Asia/Manila", month: "short", day: "numeric", year: "numeric" })} · ${new Date(session.startsAt).toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit", hour12: true }).toLowerCase()} – ${new Date(session.endsAt).toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit", hour12: true }).toLowerCase()} · ${session.coachName} · ${session.areaName}`;
/** Own immutable schedule events with independent cursor/loading/retry. history labels the same private feed for Schedule; account changes clear memory. No email/read-status claims or polling. */
export function ScheduleNotifications({ userId, history = false, refreshToken = 0 }: { userId: string; history?: boolean; refreshToken?: number }) {
  const router = useRouter(); const controller = useMemo(() => createScheduleChangeState(), [userId]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const lastRefresh = React.useRef(refreshToken);
  useEffect(() => {
    if (lastRefresh.current === refreshToken) return;
    lastRefresh.current = refreshToken;
    void controller.load(true);
  }, [controller, refreshToken]);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { controller.setAccount(userId); void controller.load(); return () => controller.setAccount(null); }, [controller, userId]);
  useEffect(() => { if (state.error) AccessibilityInfo.announceForAccessibility(state.error); }, [state.error]);
  useEffect(() => { if (!state.retryAt) return; setNow(Date.now()); const timer = setInterval(() => { setNow(Date.now()); if (Date.now() >= state.retryAt) clearInterval(timer); }, 1000); return () => clearInterval(timer); }, [state.retryAt]);
  const seconds = Math.max(0, Math.ceil((state.retryAt - now) / 1000)); const disabled = state.busy || seconds > 0;
  return <View>
    <Text accessibilityRole="header" style={styles.heading}>{history ? "Schedule history" : "Schedule updates"}</Text>
    <Text style={styles.body}>Recorded assignments and changes · Asia/Manila. Open Schedule for current details.</Text>
    {state.busy && !state.page && <View style={styles.card} accessibilityState={{ busy: true }}><ActivityIndicator color={Palette.forest} /><Text style={styles.body}>Loading schedule updates…</Text></View>}
    {state.busy && state.page && <Text style={styles.body} accessibilityLiveRegion="polite">Updating schedule history…</Text>}
    {state.error && <View style={[styles.card, styles.error]} accessibilityLiveRegion="polite"><Text style={styles.heading}>Could not load schedule updates</Text><Text style={styles.body}>{state.error}</Text>
      {state.page && <Text style={styles.body}>Showing your last loaded schedule updates.</Text>}
      <OutlineButton label={seconds ? `Retry in ${seconds}s` : "Retry schedule updates"} disabled={disabled} onPress={() => { void controller.load(true); }} style={styles.action} /></View>}
    {state.page?.items.length === 0 && <View style={styles.card}><Text style={styles.heading}>No schedule updates yet</Text><Text style={styles.body}>Your published training assignments and future changes will appear here.</Text></View>}
    {state.page?.items.map(item => <View key={item.id} style={styles.card}>
      <View style={styles.row}><Ionicons name={item.kind === "Cancelled" ? "close-circle-outline" : "calendar-outline"} size={24} color={item.kind === "Cancelled" ? Palette.error : Palette.forest} /><Text style={styles.heading}>Schedule · {item.kind === "Assigned" ? "Session assigned" : item.kind === "Changed" ? "Session changed" : "Session cancelled"}</Text></View>
      <Text style={styles.body}>{scheduledTrainingTitle(item.after.trainingKind)}{item.after.program ? ` · ${item.after.program}` : ""} · {scheduledClassLabel(item.after.trainingKind)}</Text>
      {item.before && <Text style={styles.body}>Previously: {details(item.before)}</Text>}
      <Text style={styles.body}>{item.before ? "Updated: " : ""}{details(item.after)}</Text>
      {item.after.cancellationReason && <Text style={styles.body}>Reason: {item.after.cancellationReason}</Text>}
      <Text style={styles.body}>Recorded {new Date(item.createdAt).toLocaleString("en-PH", { timeZone: "Asia/Manila", hour12: true })}</Text>
      <OutlineButton label="View current schedule" onPress={() => router.replace({ pathname: "/schedule", params: { date: scheduleDate(item.after.startsAt) } })} style={styles.action} />
    </View>)}
    {state.page?.nextCursor && <OutlineButton label={state.busy ? "Loading…" : "Load older schedule updates"} disabled={disabled} onPress={() => { void controller.load(true, true); }} style={styles.action} />}
  </View>;
}
const styles = StyleSheet.create({
  heading: { fontSize: Typography.fontSize.base, fontWeight: "700", color: Palette.navy, flexShrink: 1 },
  body: { fontSize: Typography.fontSize.sm, color: Colors.textSecondary, lineHeight: Typography.lineHeight.normal, marginTop: Spacing.sm },
  card: { backgroundColor: Palette.card, borderRadius: BorderRadius.card, borderColor: Palette.divider, borderWidth: 1, padding: Spacing.base, marginTop: Spacing.base },
  error: { borderColor: Palette.error, backgroundColor: Palette.errorSurface }, row: { flexDirection: "row", gap: Spacing.sm, alignItems: "flex-start" }, action: { marginTop: Spacing.md },
});
