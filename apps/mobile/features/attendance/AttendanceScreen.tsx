import { scheduledTrainingTitle, scheduledClassLabel } from "../schedule/training-presentation";
import React, { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { ProfileDetailHeader } from "../profile/ProfileDetailHeader";
import { Ionicons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { OwnAttendanceSession } from "@oak/shared";
import { OutlineButton } from "../../components/OutlineButton";
import { Colors, RegistrationColors as Palette, Spacing, Typography } from "../../constants/theme";
import { attendanceToday } from "../../lib/attendance-api";
import { createAttendanceState } from "./attendance-state";
import { AbsenceSheet } from "./AbsenceSheet";

const date = (value: string, options: Intl.DateTimeFormatOptions) => new Date(value).toLocaleDateString("en-PH", { timeZone: "Asia/Manila", ...options });
const time = (value: string) => new Date(value).toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit", hour12: true }).toLowerCase();

/** Accessible local action with visible pressed/focus/disabled states and wrapping labels. */
function Action({ label, onPress, disabled = false, selected = false, accessibilityLabel }: { label: string; onPress: () => void; disabled?: boolean; selected?: boolean; accessibilityLabel?: string }) {
  const [focused, setFocused] = useState(false);
  return <Pressable onPress={onPress} disabled={disabled} accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label} accessibilityState={{ disabled, selected }}
    onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
    style={({ pressed }) => [styles.action, selected && styles.active, pressed && styles.pressed, focused && styles.focus, disabled && styles.disabled]}>
    <Text style={[styles.actionText, selected && styles.white]}>{label}</Text></Pressable>;
}

function SessionCard({ row, onReason, onPrevious }: { row: OwnAttendanceSession; onReason: () => void; onPrevious: () => void }) {
  return <View style={styles.card}>
    <View style={styles.sessionRow}><View style={styles.dateChip}>
      <Text style={styles.small}>{date(row.startsAt, { weekday: "short" })}</Text><Text style={styles.heading}>{date(row.startsAt, { day: "numeric" })}</Text>
    </View><View style={styles.details}>
      <Text style={styles.heading}>{scheduledTrainingTitle(row.trainingKind)}</Text>
      <Text style={styles.body}>{row.program ? `${row.program === "kyorugi" ? "Kyorugi" : row.program === "poomsae" ? "Poomsae" : "Mixed program"} · ` : ""}{scheduledClassLabel(row.trainingKind)}</Text>
      <Text style={styles.body}>{time(row.startsAt)} – {time(row.endsAt)}{date(row.startsAt, { year: "numeric", month: "numeric", day: "numeric" }) !== date(row.endsAt, { year: "numeric", month: "numeric", day: "numeric" }) ? ` · ends ${date(row.endsAt, { month: "short", day: "numeric" })}` : ""}</Text>
      <Text style={styles.small}>Coach: {row.coachName}</Text><Text style={styles.small}>{row.areaName}</Text>
    </View></View>
    <Text style={[styles.badge, row.mark === "Present" ? styles.success : row.mark === "Absent" ? styles.danger : styles.neutral]}>{row.mark}</Text>
    {row.mark === "Unmarked" && <Text style={styles.small}>Attendance has not been marked by Admin.</Text>}
    {row.request && <View style={[styles.notice, row.request.state === "Approved" ? styles.success : row.request.state === "Rejected" ? styles.danger : styles.warning]}>
      <Text style={styles.body}>Reason {row.request.state === "Pending" ? "pending review" : row.request.state.toLowerCase()}</Text>
    </View>}
    {row.medicalCreditState === "Available" && <Text style={styles.small}>Medical credit available for a future renewal. This class remains Absent; the current package is not refunded.</Text>}
    {row.medicalCreditState === "Void" && <Text style={styles.small}>The previous medical credit is void.</Text>}
    {row.medicalCreditState === "Redeemed" && <Text style={styles.small}>Medical credit used in a confirmed renewal. The granted session is preserved; this class cannot earn another credit.</Text>}
    {row.mark === "Absent" && row.attendanceId && <Action label={!row.request ? "Submit reason" : row.request.state === "Rejected" ? "View reason / resubmit" : "View absence reason"} onPress={onReason} />}
    {row.previousRequestId && <Action label="View previous absence reason" onPress={onPrevious} />}
  </View>;
}

/**
 * Render own monthly summary, filters and started-class history following profile.png.
 * @param userId Verified route identity; the route remounts this screen when the account changes.
 * @returns Safe-area detail screen with explicit refresh, paging and recoverable errors.
 * @remarks Own reads and separate protected absence reason sheet; no private persistence or renewal-credit spending.
 */
export function StudentAttendance({ userId }: { userId: string }): React.JSX.Element {
  const router = useRouter(); const insets = useSafeAreaInsets();
  const controller = useMemo(() => createAttendanceState(), [userId]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const [now, setNow] = useState(Date.now());
  const [selectedReason, setSelectedReason] = useState<OwnAttendanceSession | null>(null);
  const [historyRequestId, setHistoryRequestId] = useState<string | undefined>();
  useEffect(() => { controller.setAccount(userId); void controller.refresh(false); return () => controller.setAccount(null); }, [controller, userId]);
  useEffect(() => { if (state.retryAt <= Date.now()) return; setNow(Date.now()); const timer = setInterval(() => { setNow(Date.now()); if (Date.now() >= state.retryAt) clearInterval(timer); }, 1000); return () => clearInterval(timer); }, [state.retryAt]);
  useEffect(() => { if (state.error) AccessibilityInfo.announceForAccessibility(state.error); }, [state.error]);
  const seconds = Math.max(0, Math.ceil((state.retryAt - now) / 1000)); const disabled = state.busy || seconds > 0;
  const monthTitle = date(`${state.month}-15T00:00:00.000Z`, { month: "long", year: "numeric" });
  const summary = state.summary;
  function month(offset: number) { const d = new Date(`${state.month}-01T00:00:00.000Z`); d.setUTCMonth(d.getUTCMonth() + offset); controller.month(d.toISOString().slice(0, 7)); }
  return <View style={styles.root}>
    <ProfileDetailHeader title="Attendance Record" onBack={() => router.dismissTo("/profile")} />
    <ScrollView contentContainerStyle={[styles.content, { paddingLeft: insets.left + Spacing.screenPadding, paddingRight: insets.right + Spacing.screenPadding, paddingBottom: insets.bottom + Spacing.xl }]}
      refreshControl={<RefreshControl refreshing={state.busy && !!summary} onRefresh={() => { void controller.refresh(); }} colors={[Palette.forest]} tintColor={Palette.forest} />}>
      {state.error && <View style={[styles.card, styles.warning]} accessibilityLiveRegion="polite"><Text style={styles.body}>{state.error}</Text>
        {state.stale && <Text style={styles.small}>Showing previously loaded records. Refresh to see corrections.</Text>}
        <Action label={seconds ? `Retry in ${seconds}s` : "Refresh attendance"} disabled={disabled} onPress={() => { void controller.refresh(); }} /></View>}
      {state.busy && <View style={styles.loading} accessibilityLiveRegion="polite"><ActivityIndicator color={Palette.forest} /><Text style={styles.body}>Loading attendance…</Text></View>}
      {summary && <View style={styles.card}>
        <Text style={styles.small}>Attendance rate · {monthTitle}</Text>
        <View style={styles.summaryRow}><Text style={styles.rate}>{summary.attendanceRate === null ? "—" : `${summary.attendanceRate}%`}</Text>
          <Text style={[styles.body, styles.details]}>{summary.present} Present of {summary.markedCount} marked sessions</Text></View>
        <View style={styles.track} accessible={false}><View style={[styles.progress, { width: `${summary.attendanceRate ?? 0}%` }]} /></View>
        <View style={styles.summaryRow}><View style={[styles.count, styles.success]}><Text style={styles.heading}>{summary.present}</Text><Text style={styles.body}>Present</Text></View>
          <View style={[styles.count, styles.danger]}><Text style={styles.heading}>{summary.absent}</Text><Text style={styles.body}>Absent</Text></View></View>
        <Text style={styles.small}>{summary.unmarked} Unmarked · Excluded from the rate along with future and cancelled classes.</Text>
        {summary.balance && <View style={styles.balance}><Text style={styles.heading}>Current package</Text>
          <Text style={styles.body}>{summary.balance.usedSessions} used · {summary.balance.remainingSessions} remaining of {summary.balance.totalSessions}</Text>
          <Text style={styles.small}>{summary.balance.unconsumedReservations} remaining sessions reserved for classes. Package totals apply across all months.</Text>
          <Text style={styles.small}>{summary.availableMedicalCredits} medical credits for a future renewal; not added to this balance.</Text></View>}
      </View>}
      <View style={styles.filters}>{(["all", "present", "absent", "unmarked"] as const).map(filter => <Action key={filter} label={filter === "all" ? "All" : `${filter[0]!.toUpperCase()}${filter.slice(1)}`} selected={state.filter === filter} disabled={disabled} onPress={() => controller.filter(filter)} />)}</View>
      <Text style={styles.heading} accessibilityRole="header">Session history</Text>
      <View style={styles.monthRow}><Action label="‹" accessibilityLabel="Previous month" disabled={disabled || state.month === "1900-01"} onPress={() => month(-1)} />
        <Text style={[styles.heading, styles.month]}>{monthTitle}</Text><Action label="›" accessibilityLabel="Next month" disabled={disabled || state.month === "9998-12"} onPress={() => month(1)} /></View>
      <Action label="This month" disabled={disabled} onPress={() => { const current = attendanceToday(); if (current === state.month) void controller.refresh(); else controller.month(current); }} />
      <Text style={styles.small}>Asia/Manila time · Started, published classes only</Text>
      {summary?.availability === "not-enrolled" ? <View style={styles.card}><Ionicons name="calendar-outline" size={32} color={Palette.forest} accessible={false} />
        <Text style={styles.heading}>No training enrollment yet</Text><Text style={styles.body}>Your attendance record will appear after enrollment and your first class starts.</Text>
        <OutlineButton label="Browse Training" onPress={() => router.replace("/training")} /></View>
        : state.page && !state.page.items.length ? <View style={styles.card}><Text style={styles.heading}>{summary?.availability === "no-records" ? "No started training sessions this month" : "No matching sessions"}</Text>
          <Text style={styles.body}>{summary?.availability === "no-records" ? "Choose another month to view earlier records. Upcoming classes are in Schedule." : "Choose All or another attendance filter."}</Text></View> : null}
      {state.page?.items.map(row => <SessionCard key={row.assignmentId} row={row} onReason={() => { setHistoryRequestId(undefined); setSelectedReason(row); }} onPrevious={() => { if (row.previousRequestId) { setHistoryRequestId(row.previousRequestId); setSelectedReason(row); } }} />)}
      {state.page?.nextCursor && <Action label="Load more sessions" disabled={disabled} onPress={() => { void controller.more(); }} />}
      {state.page && <Text style={styles.small}>Updated {date(state.page.retrievedAt, { month: "short", day: "numeric" })}, {time(state.page.retrievedAt)} · Pull down to refresh.</Text>}
    </ScrollView>
    {selectedReason && <AbsenceSheet key={`${userId}:${selectedReason.attendanceId}:${selectedReason.attendanceVersion}:${historyRequestId ?? "current"}`} userId={userId} row={selectedReason} {...(historyRequestId ? { historyRequestId } : {})}
      onSubmitted={() => { void controller.refresh(); }} onClose={() => { setSelectedReason(null); void controller.refresh(); }} />}
  </View>;
}
const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: Palette.page },
  content: { gap: 16, paddingTop: 24 },
  card: { backgroundColor: Palette.card, padding: 16, borderWidth: 1, borderColor: Palette.divider, borderRadius: 12, gap: 12 },
  action: { minWidth: 48, minHeight: 48, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 24, borderWidth: 2, borderColor: Palette.divider, backgroundColor: Palette.card, justifyContent: "center", alignItems: "center" },
  actionText: { color: Palette.navy, fontSize: 14, fontWeight: "600", textAlign: "center" }, active: { backgroundColor: Palette.forest, borderColor: Palette.forest }, white: { color: "white" },
  pressed: { opacity: 0.7 }, focus: { borderColor: Palette.gold }, disabled: { opacity: 0.5 },
  heading: { color: Palette.navy, fontSize: 16, fontWeight: "600", lineHeight: 24 }, body: { color: Palette.navy, fontSize: 14, lineHeight: 22 }, small: { color: Colors.textSecondary, fontSize: 12, lineHeight: 18 },
  summaryRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }, rate: { color: Palette.navy, fontSize: Typography.fontSize.display, fontWeight: "700" },
  count: { flexGrow: 1, flexBasis: 100, padding: 12, borderRadius: 8 }, track: { height: 4, backgroundColor: Palette.divider, borderRadius: 4, overflow: "hidden" }, progress: { height: 4, backgroundColor: Palette.forest },
  success: { backgroundColor: Palette.successSurface }, danger: { backgroundColor: Palette.errorSurface }, neutral: { backgroundColor: Palette.page }, warning: { backgroundColor: Palette.warningSurface },
  balance: { borderTopWidth: 1, borderColor: Palette.divider, paddingTop: 12, gap: 4 }, filters: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  monthRow: { flexDirection: "row", alignItems: "center", gap: 8 }, month: { flex: 1, textAlign: "center" }, sessionRow: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  dateChip: { backgroundColor: Palette.page, borderRadius: 8, padding: 8, alignItems: "center", minWidth: 48 }, details: { flex: 1, gap: 4 },
  badge: { alignSelf: "flex-start", paddingHorizontal: 12, paddingVertical: 4, borderRadius: 24, color: Palette.navy, fontSize: 12, fontWeight: "600" }, notice: { padding: 12, borderRadius: 8 }, loading: { flexDirection: "row", alignItems: "center", gap: 12 },
});
