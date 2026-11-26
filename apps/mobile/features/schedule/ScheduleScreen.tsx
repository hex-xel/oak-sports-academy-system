import { scheduledTrainingTitle, scheduledClassLabel } from "./training-presentation";
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, ActivityIndicator, Alert, RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import { Ionicons } from "@expo/vector-icons";
import type { OwnScheduledSession } from "@oak/shared";
import { BottomNav } from "../../components/BottomNav";
import { OutlineButton } from "../../components/OutlineButton";
import { scheduleDate, scheduleMonth } from "../../lib/schedule-api";
import { Colors, RegistrationColors as Palette, Spacing, Typography, BorderRadius } from "../../constants/theme";
import { createScheduleState } from "./schedule-state";
import { createEvaluationState } from "./module-3-schedule-state";
import type { OwnEvaluation } from "../../lib/module-3-schedule-api";
import { scheduleSelection } from "../../lib/schedule-selection";
import { ScheduleNotifications } from "../notifications/ScheduleNotifications";
import { EvaluationNotifications } from "../notifications/EvaluationNotifications";

const title = (row: OwnScheduledSession) => scheduledTrainingTitle(row.trainingKind);
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit", hour12: true }).toLowerCase();
const dateLabel = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-PH", { timeZone: "UTC", weekday: "short", month: "long", day: "numeric", year: "numeric" });
const status = (row: OwnScheduledSession, now: number) => row.status === "Cancelled" ? "Cancelled" : Date.parse(row.endsAt) <= now ? "Past"
  : Date.parse(row.startsAt) <= now ? "In progress" : scheduleDate(row.startsAt) === scheduleDate(new Date(now).toISOString()) ? "Today" : "Upcoming";
const evaluationStatus = (row: OwnEvaluation, now: number) => row.status === "CANCELLED" ? "Cancelled" : row.membership === "RELEASED" ? "Removed from evaluation"
  : Date.parse(row.endsAt) <= now ? "Past" : Date.parse(row.startsAt) <= now ? "In progress" : "Upcoming";

/**
 * Approved own Student calendar → session details → class list → bottom navigation.
 * @param userId Verified Student identity; route keys this component by account.
 * @param initialDate Untrusted local calendar hint; validated without granting record access.
 * @returns Real-data, paginated date selection with explicit loading/empty/stale/error/retry states.
 * @remarks No booking, sample classes, attendance claims, mutations or private persistence.
 */
export function StudentSchedule({ userId, initialDate }: { userId: string; initialDate?: unknown }) {
  const insets = useSafeAreaInsets(); const controller = useMemo(() => createScheduleState(), [userId]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const evaluations = useMemo(() => createEvaluationState(), [userId]);
  const evaluation = useSyncExternalStore(evaluations.subscribe, evaluations.getSnapshot, evaluations.getSnapshot);
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const [now, setNow] = useState(Date.now());
  const scroll = useRef<React.ElementRef<typeof ScrollView>>(null); const detailsY = useRef(0);
  useEffect(() => { controller.setAccount(userId); return () => controller.setAccount(null); }, [controller, userId]);
  useEffect(() => { evaluations.scope(userId, state.month); void evaluations.refresh(false); return () => evaluations.scope(null, ""); }, [evaluations, userId, state.month]);
  useEffect(() => { if (scheduleSelection(initialDate)) controller.openDate(initialDate); else void controller.refresh(false); }, [controller, initialDate]);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), Math.max(state.retryAt, evaluation.retryAt) > Date.now() ? 1000 : 60_000); return () => clearInterval(timer); }, [state.retryAt, evaluation.retryAt]);
  useEffect(() => { if (state.error) AccessibilityInfo.announceForAccessibility(state.error); }, [state.error]);
  const calendar = scheduleMonth(state.month); const items = state.page?.items ?? [];
  const selected = items.filter(row => scheduleDate(row.startsAt) === state.selected);
  const evaluationItems = [...evaluation.page?.items ?? []].sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id));
  const selectedEvaluations = evaluationItems.filter(row => scheduleDate(row.startsAt) === state.selected);
  const evaluationSeconds = Math.max(0, Math.ceil((evaluation.retryAt - now) / 1000));
  const seconds = Math.max(0, Math.ceil((state.retryAt - now) / 1000)); const cooling = seconds > 0;
  const monthTitle = new Date(`${state.month}-01T00:00:00Z`).toLocaleDateString("en-PH", { month: "long", year: "numeric", timeZone: "UTC" });
  const refresh = () => {
    if (state.busy || cooling) return;
    void controller.refresh();
    void evaluations.refresh();
    setHistoryRefresh(value => value + 1);
  };
  function month(offset: number) {
    const value = new Date(`${state.month}-01T00:00:00Z`); value.setUTCMonth(value.getUTCMonth() + offset); controller.month(value.toISOString().slice(0, 7));
  }
  return <View style={[styles.root, { paddingTop: insets.top }]}><StatusBar style="dark" />
    <ScrollView ref={scroll} contentContainerStyle={styles.content} refreshControl={<RefreshControl refreshing={state.activity === "refreshing"}
      onRefresh={refresh} enabled={!state.busy && !cooling} tintColor={Palette.forest} colors={[Palette.forest]} />}>
      <Text style={styles.title} accessibilityRole="header"
        accessibilityActions={[{ name: "refresh", label: "Refresh schedule and history" }]}
        onAccessibilityAction={event => { if (event.nativeEvent.actionName === "refresh") refresh(); }}>Schedule</Text>
      <View style={styles.calendar} accessibilityLabel="Your class calendar, Asia/Manila">
        <View style={styles.monthRow}>
          <TouchableOpacity style={[styles.arrow, (cooling || state.month === "1900-01") && styles.disabled]} disabled={cooling || state.month === "1900-01"} onPress={() => month(-1)} accessibilityRole="button" accessibilityLabel="Previous month" accessibilityState={{ disabled: cooling || state.month === "1900-01" }}><Ionicons name="chevron-back" size={20} color={Palette.navy} /></TouchableOpacity>
          <Text style={styles.heading} accessibilityRole="header">{monthTitle}</Text>
          <TouchableOpacity style={[styles.arrow, (cooling || state.month === "9998-12") && styles.disabled]} disabled={cooling || state.month === "9998-12"} onPress={() => month(1)} accessibilityRole="button" accessibilityLabel="Next month" accessibilityState={{ disabled: cooling || state.month === "9998-12" }}><Ionicons name="chevron-forward" size={20} color={Palette.navy} /></TouchableOpacity>
        </View>
        <View style={styles.week}>{["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map(day => <Text key={day} style={styles.weekday}>{day}</Text>)}</View>
        <View style={styles.grid}>{calendar.days.map(day => {
          const count = items.filter(row => row.status === "Published" && scheduleDate(row.startsAt) === day).length +
            evaluationItems.filter(row => row.status === "PUBLISHED" && row.membership === "ACTIVE" && scheduleDate(row.startsAt) === day).length;
          const active = state.selected === day; const today = day === scheduleDate(new Date(now).toISOString());
          return <TouchableOpacity key={day} style={styles.day} onPress={() => { controller.select(day); AccessibilityInfo.announceForAccessibility(`${dateLabel(day)} selected.`); }}
            accessibilityRole="button" accessibilityState={{ selected: active }} accessibilityLabel={`${dateLabel(day)}${today ? ", today" : ""}, ${count} assigned sessions${state.page?.nextCursor || evaluation.page?.nextCursor ? ", more records available" : ""}`}>
            <View style={[styles.dayNumber, active && styles.selected, today && !active && styles.today]}><Text style={[styles.dayText, !day.startsWith(state.month) && styles.dim, active && styles.white]}>{Number(day.slice(8))}</Text></View>
            <View style={[styles.dot, !count && styles.noDot]} />
          </TouchableOpacity>;
        })}</View>
        <View style={styles.legend}><View style={styles.dot} /><Text style={styles.small}>Assigned class or evaluation · Manila time</Text></View>
      </View>
      {state.busy && <View style={styles.loading} accessibilityLiveRegion="polite" accessibilityState={{ busy: true }}><ActivityIndicator color={Palette.forest} /><Text style={styles.body}>{state.activity === "paging" ? "Loading more classes…" : state.activity === "refreshing" ? "Refreshing your schedule…" : "Loading your schedule…"}</Text></View>}
      {!!state.error && <View style={[styles.card, styles.error]} accessibilityLiveRegion="polite"><Text style={styles.heading}>Could not load schedule</Text><Text style={styles.body}>{state.error}</Text>
        {!!state.page && <Text style={styles.body}>Showing previously loaded records. Refresh to check for changes.</Text>}
        <OutlineButton label={cooling ? `Retry in ${seconds}s` : "Retry schedule"} disabled={state.busy || cooling} onPress={() => { void controller.refresh(); }} style={styles.action} />
      </View>}
      {state.page?.availability === "not-enrolled" && <View style={styles.card}><Text style={styles.heading}>No recorded enrollment</Text><Text style={styles.body}>Training schedules appear after payment confirmation and an Administrator assigns your class.</Text></View>}
      <Text style={styles.section} onLayout={event => { detailsY.current = event.nativeEvent.layout.y; }}>SESSION DETAILS</Text>
      {!state.selected ? <View style={[styles.card, styles.empty]}><Ionicons name="calendar-outline" size={28} color={Colors.textSecondary} /><Text style={styles.heading}>No date selected</Text><Text style={[styles.body, styles.center]}>Tap a date on the calendar to see its sessions, details and time, or select a class below.</Text></View>
        : selected.length === 0 && selectedEvaluations.length === 0 ? <View style={[styles.card, styles.empty]}><Text style={styles.heading}>{dateLabel(state.selected)}</Text><Text style={styles.body}>{!state.page ? state.error ? "Retry the schedule to check this date." : "Waiting for your schedule…" : state.page.nextCursor || evaluation.page?.nextCursor ? "No session appears in the loaded records for this date. Load more classes or evaluations below to check the rest." : "No session appears in the loaded records for this date. Check evaluation loading status and Schedule history below."}</Text></View>
        : selected.map(row => <View key={row.assignmentId} style={[styles.card, row.status === "Published" && styles.detail]}>
          <View style={styles.row}><Text style={[styles.heading, styles.flex, row.status === "Published" && styles.white]}>{title(row)}</Text><Text style={styles.badge}>{status(row, now)}</Text></View>
          <Text style={[styles.body, row.status === "Published" && styles.white]}>{row.program ? row.program[0]!.toUpperCase() + row.program.slice(1) : "Introduction and Basic Fundamentals"}</Text>
          <Detail icon="time-outline" label="Date & time" value={`${dateLabel(scheduleDate(row.startsAt))} · ${time(row.startsAt)} – ${scheduleDate(row.endsAt) !== scheduleDate(row.startsAt) ? dateLabel(scheduleDate(row.endsAt)) + " " : ""}${time(row.endsAt)}`} dark={row.status === "Published"} />
          <Detail icon={row.trainingKind === "experienced-elite" ? "person-outline" : "people-outline"} label="Class type" value={scheduledClassLabel(row.trainingKind)} dark={row.status === "Published"} />
          <Detail icon="person-outline" label="Coach" value={row.coachName} dark={row.status === "Published"} />
          <Detail icon="location-outline" label="Training area" value={row.areaName} dark={row.status === "Published"} />
          {row.cancellationReason && <Text style={styles.body}>Cancelled: {row.cancellationReason}</Text>}
        </View>)}
      {selectedEvaluations.map(row => {
        const active = row.status === "PUBLISHED" && row.membership === "ACTIVE";
        return <View key={row.id} style={[styles.card, active && styles.detail]}>
          <View style={styles.row}><Text style={[styles.heading, styles.flex, active && styles.white]}>Module 3</Text><Text style={styles.badge}>{evaluationStatus(row, now)}</Text></View>
          <Text style={[styles.body, active && styles.white]}>Evaluation and Belt Promotion</Text>
          <Detail icon="time-outline" label="Date & time" value={`${dateLabel(scheduleDate(row.startsAt))} · ${time(row.startsAt)} – ${dateLabel(scheduleDate(row.endsAt))} ${time(row.endsAt)}`} dark={active} />
          <Detail icon="people-outline" label="Session type" value="Group evaluation" dark={active} />
          <Detail icon="person-outline" label="Coach" value={row.coachName} dark={active} />
          <Detail icon="location-outline" label="Training area" value={row.areaName} dark={active} />
          {row.cancellationReason && <Text style={styles.body}>Cancelled: {row.cancellationReason}</Text>}
        </View>;
      })}
      <Text style={styles.section}>CLASS SCHEDULE</Text>
      {!state.busy && !state.error && state.page && !items.length && <View style={styles.card}><Text style={styles.heading}>No assigned classes in this view</Text><Text style={styles.body}>Try another month or refresh after your Administrator assigns a class.</Text></View>}
      {items.map(row => <TouchableOpacity key={row.assignmentId} style={[styles.card, styles.listRow]} accessibilityRole="button" accessibilityLabel={`${title(row)}, ${dateLabel(scheduleDate(row.startsAt))}, ${time(row.startsAt)}, ${status(row, now)}. View session details.`}
        onPress={() => { controller.select(scheduleDate(row.startsAt)); scroll.current?.scrollTo({ y: Math.max(0, detailsY.current - Spacing.sm), animated: true }); AccessibilityInfo.announceForAccessibility("Session details updated above the class list."); }}>
        <View style={styles.dateTile}><Text style={styles.small}>{new Date(row.startsAt).toLocaleDateString("en-PH", { timeZone: "Asia/Manila", weekday: "short" }).toUpperCase()}</Text><Text style={styles.heading}>{Number(scheduleDate(row.startsAt).slice(8))}</Text></View>
        <View style={styles.flex}><Text style={styles.heading}>{title(row)}</Text><Text style={styles.small}>{time(row.startsAt)} – {time(row.endsAt)} · {status(row, now)}</Text><Text style={styles.small}>{scheduledClassLabel(row.trainingKind)} · {row.coachName}</Text></View>
      </TouchableOpacity>)}
      {!!state.page?.nextCursor && <OutlineButton label={state.activity === "paging" ? "Loading more classes…" : "Load more classes"} disabled={state.busy || cooling} onPress={() => { void controller.more(); }} style={styles.action} />}
      <Text style={styles.section}>MODULE 3 EVALUATIONS</Text>
      {evaluation.busy && <View style={styles.loading} accessibilityLiveRegion="polite"><ActivityIndicator color={Palette.forest} /><Text style={styles.body}>Loading your evaluations…</Text></View>}
      {!!evaluation.error && <View style={[styles.card, styles.error]} accessibilityLiveRegion="polite"><Text style={styles.heading}>Could not load evaluations</Text><Text style={styles.body}>{evaluation.error}</Text>{evaluation.page && <Text style={styles.body}>Showing previously loaded evaluations. Refresh to check for changes.</Text>}</View>}
      {!evaluation.busy && !evaluation.error && evaluation.page && !evaluationItems.length && <View style={styles.card}><Text style={styles.heading}>No assigned evaluations in this view</Text><Text style={styles.body}>Your evaluation appears after Admin publishes your reviewed application’s schedule.</Text></View>}
      {evaluationItems.map(row => <TouchableOpacity key={row.id} style={[styles.card, styles.listRow]} accessibilityRole="button" accessibilityLabel={`Module 3 evaluation, ${dateLabel(scheduleDate(row.startsAt))}, ${time(row.startsAt)}, ${evaluationStatus(row, now)}. View details.`}
        onPress={() => { controller.select(scheduleDate(row.startsAt)); scroll.current?.scrollTo({ y: Math.max(0, detailsY.current - Spacing.sm), animated: true }); AccessibilityInfo.announceForAccessibility("Evaluation details updated above the class list."); }}>
        <View style={styles.dateTile}><Text style={styles.small}>{new Date(row.startsAt).toLocaleDateString("en-PH", { timeZone: "Asia/Manila", weekday: "short" }).toUpperCase()}</Text><Text style={styles.heading}>{Number(scheduleDate(row.startsAt).slice(8))}</Text></View>
        <View style={styles.flex}><Text style={styles.heading}>Module 3 · Evaluation</Text><Text style={styles.small}>{time(row.startsAt)} – {time(row.endsAt)} · {evaluationStatus(row, now)}</Text><Text style={styles.small}>{row.coachName} · {row.areaName}</Text></View>
      </TouchableOpacity>)}
      <OutlineButton label={evaluationSeconds ? `Retry evaluations in ${evaluationSeconds}s` : evaluation.error ? "Retry evaluations" : "Refresh evaluations"} disabled={evaluation.busy || evaluationSeconds > 0} onPress={() => { void evaluations.refresh(); }} style={styles.action} />
      {!!evaluation.page?.nextCursor && <OutlineButton label="Load more evaluations" disabled={evaluation.busy || evaluationSeconds > 0} onPress={() => { void evaluations.more(); }} style={styles.action} />}
      <Text style={[styles.body, styles.action]}>Earlier assignments and changes appear in Schedule history.</Text>
      <View style={styles.action}><ScheduleNotifications key={userId} userId={userId} history refreshToken={historyRefresh} /></View>
      <View style={styles.action}><EvaluationNotifications key={userId} userId={userId} history refreshToken={historyRefresh}/></View>
    </ScrollView><BottomNav activeTab="schedule" onUnavailableSelection={() => Alert.alert("Section unavailable", "Profile is not available yet.")} />
  </View>;
}
function Detail({ icon, label, value, dark }: { icon: React.ComponentProps<typeof Ionicons>["name"]; label: string; value: string; dark: boolean }) {
  return <View style={styles.detailRow}><Ionicons name={icon} size={20} color={dark ? Palette.gold : Palette.forest} /><View style={styles.flex}><Text style={[styles.small, dark && styles.white]}>{label.toUpperCase()}</Text><Text style={[styles.body, dark && styles.white]}>{value}</Text></View></View>;
}
const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: Palette.page }, content: { padding: Spacing.screenPadding, paddingBottom: Spacing.xxl },
  disabled: { opacity: 0.4 },
  title: { fontSize: Typography.fontSize.xxl, fontWeight: "700", color: Palette.navy, marginBottom: Spacing.base }, heading: { fontSize: Typography.fontSize.base, fontWeight: "700", color: Palette.navy },
  calendar: { backgroundColor: Palette.card, borderWidth: 1, borderColor: Palette.divider, borderRadius: BorderRadius.card, padding: Spacing.sm, marginBottom: Spacing.base },
  monthRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" }, arrow: { minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" },
  week: { flexDirection: "row" }, weekday: { width: "14.285714%", textAlign: "center", fontSize: 10, color: Colors.textSecondary, paddingVertical: Spacing.sm },
  grid: { flexDirection: "row", flexWrap: "wrap" }, day: { width: "14.285714%", minHeight: 48, alignItems: "center", justifyContent: "center" },
  dayNumber: { minWidth: 30, minHeight: 30, padding: 3, borderRadius: 30, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: "transparent" },
  dayText: { color: Palette.navy, fontSize: 12 }, selected: { backgroundColor: Palette.forest }, today: { borderColor: Palette.forest }, dim: { color: Palette.progressRemaining }, white: { color: Colors.textOnDark },
  dot: { width: 4, height: 4, borderRadius: 4, backgroundColor: Palette.gold, marginTop: 3 }, noDot: { backgroundColor: "transparent" }, legend: { flexDirection: "row", gap: Spacing.sm, alignItems: "center", paddingVertical: Spacing.sm },
  small: { fontSize: Typography.fontSize.xs, color: Colors.textSecondary, marginTop: 3 }, body: { fontSize: Typography.fontSize.sm, color: Colors.textSecondary, marginTop: Spacing.sm, lineHeight: Typography.lineHeight.normal },
  section: { fontSize: Typography.fontSize.xs, fontWeight: "700", color: Colors.textSecondary, marginBottom: Spacing.sm, marginTop: Spacing.sm },
  card: { backgroundColor: Palette.card, borderWidth: 1, borderColor: Palette.divider, borderRadius: BorderRadius.card, padding: Spacing.base, marginBottom: Spacing.base },
  empty: { borderStyle: "dashed", minHeight: 130, alignItems: "center", justifyContent: "center", gap: Spacing.sm }, center: { textAlign: "center" }, detail: { backgroundColor: Palette.forest, borderColor: Palette.forest },
  row: { flexDirection: "row", alignItems: "flex-start", gap: Spacing.sm }, flex: { flex: 1 }, badge: { backgroundColor: Palette.gold, color: Palette.navy, borderRadius: 12, paddingHorizontal: 8, paddingVertical: 3, fontSize: 10, fontWeight: "700" },
  detailRow: { flexDirection: "row", gap: Spacing.md, alignItems: "flex-start", marginTop: Spacing.md }, listRow: { flexDirection: "row", gap: Spacing.md, alignItems: "center", minHeight: 64 },
  dateTile: { backgroundColor: Palette.page, borderRadius: 8, padding: Spacing.sm, alignItems: "center", minWidth: 44 }, action: { marginTop: Spacing.md },
  loading: { flexDirection: "row", alignItems: "center", gap: Spacing.md, marginBottom: Spacing.base }, error: { backgroundColor: Palette.errorSurface, borderColor: Palette.error },
});
