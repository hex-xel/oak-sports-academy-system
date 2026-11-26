import {ModuleProgressCard} from "../training/ModuleProgressCard";
import {SessionProgressRing} from "./SessionProgressRing";
import { scheduledTrainingTitle, scheduledClassLabel } from "../schedule/training-presentation";
import React, { useEffect, useState } from "react";
import { AccessibilityInfo, ActivityIndicator, Alert, AppState, Image, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { useStudentHome } from "./useStudentHome";
import { Colors, Typography, Spacing, BorderRadius, RegistrationColors as Palette } from "../../constants/theme";
import { PrimaryButton } from "../../components/PrimaryButton";
import { OutlineButton } from "../../components/OutlineButton";
import { BottomNav } from "../../components/BottomNav";
import type { StudentHomePaidPackage } from "@oak/shared";
import {useBeltRecord} from "../profile/useBeltRecord";
import { scheduleDate } from "../../lib/schedule-api";

/**
 * Render a current Student's real Home using the approved card/crest visual system.
 * @param props.userId Verified current account ID; parent keys the component by identity.
 * @returns Read-only Home with bounded loading, same-account stale feedback and retry.
 * @remarks Loads on mount, keeps data only in component memory, suppresses duplicate
 * requests and ignores replies after unmount. Never infers paid training or rank.
 */
export function HomeSummary({ userId }: { userId: string }): React.JSX.Element {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { snapshot, status, error, refresh } = useStudentHome(userId);
  const loading = status === "idle" || status === "loading" || status === "refreshing";
  useEffect(() => {
    if (status === "loaded") AccessibilityInfo.announceForAccessibility("Home updated.");
  }, [status]);

  const type = snapshot?.student.studentType === "newly-white-belt" ? "Newly White Belt"
    : snapshot?.student.studentType === "experienced" ? "Experienced Student" : "Type not recorded";
  const homeRetrievedAt = snapshot?.retrievedAt;
  const belt=useBeltRecord(userId,homeRetrievedAt);
  const paid = snapshot?.trainingPackage.availability === "recorded" ? snapshot.trainingPackage.value : null;
  const balance = snapshot?.sessionBalance.availability === "recorded" ? snapshot.sessionBalance.value : null;
  const [localStatus, setLocalStatus] = useState<{ key: string; status: StudentHomePaidPackage["status"] } | null>(null);
  const validityKey = paid && snapshot ? `${paid.id}:${snapshot.retrievedAt}` : "";
  const packageStatus = localStatus?.key === validityKey ? localStatus.status : paid?.status;
  useEffect(() => {
    if (!paid || !snapshot) return;
    // Server clock anchors validity; monotonic elapsed time handles expiry while open
    // without polling or trusting the phone's timezone/wall clock for entitlement.
    const origin = performance.now(); const serverTime = Date.parse(snapshot.retrievedAt);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      if (timer) clearTimeout(timer);
      const now = serverTime + performance.now() - origin;
      const start = Date.parse(paid.startsAt); const end = Date.parse(paid.endsAt);
      const status = now >= end ? "expired" : now < start ? "not-started" : "active";
      setLocalStatus({ key: validityKey, status });
      const next = now < start ? start : now < end ? end : null;
      if (next !== null) timer = setTimeout(update, Math.min(2_147_483_647, Math.max(1, next - now)));
    };
    update();
    const subscription = AppState.addEventListener("change", value => { if (value === "active") update(); });
    return () => { if (timer) clearTimeout(timer); subscription.remove(); };
  }, [paid, snapshot?.retrievedAt, validityKey]);
  const activePackage = packageStatus === "active";
  const nextSession = snapshot?.nextSession.availability === "recorded" ? snapshot.nextSession.value : null;
  const formatValidity = (value: string) => new Date(value).toLocaleString("en-PH", { timeZone: "Asia/Manila" });

  return (
    <View style={[styles.rootContainer, { paddingTop: insets.top }]}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.scrollContent}
        refreshControl={<RefreshControl refreshing={loading && snapshot !== null}
          onRefresh={() => { void refresh(); }} tintColor={Colors.brandForestGreen}
          colors={[Colors.brandForestGreen]} />}>
        <View style={styles.header}>
          <View style={styles.greeting}>
            <Text style={styles.welcomeSubtitle} accessibilityRole="header" accessible
              accessibilityActions={[{ name: "refresh", label: "Refresh Home" }]}
              onAccessibilityAction={event => { if (event.nativeEvent.actionName === "refresh" && !loading) void refresh(); }}>Welcome back,</Text>
            <Text style={styles.welcomeTitle}>{snapshot?.student.greetingName ?? "Student"}</Text>
          </View>
          <View style={styles.profileBadge}>
            <Image source={require("../../assets/images/logo.png")} style={styles.profileLogo}
              resizeMode="contain" accessibilityLabel="Oak Sports Academy crest" />
          </View>
        </View>

        {loading && !snapshot && <View style={styles.card} accessibilityLiveRegion="polite"
          accessibilityState={{ busy: true }}>
          <ActivityIndicator color={Colors.brandForestGreen} />
          <Text style={styles.cardDescription}>Loading your Home…</Text>
        </View>}

        {error && <View style={styles.card} accessibilityLiveRegion="polite">
          <Text style={styles.cardMainTitle}>{snapshot ? "Home could not be refreshed" : "Home unavailable"}</Text>
          <Text style={styles.cardDescription}>{snapshot ? "Showing your last loaded summary. " : ""}{error}</Text>
          <PrimaryButton label="Retry" loading={loading} variant="forest"
            style={styles.action} onPress={() => { void refresh(); }} />
        </View>}

        {snapshot && <>
          <View style={styles.beltCard}>
            <View style={styles.beltDecoration} pointerEvents="none" />
            <Text style={styles.beltCardLabel}>Current belt</Text>
            <Text style={styles.beltName}>{belt.record?.currentBelt??(belt.busy ? "Loading belt…" : belt.error ? "Belt record unavailable" : "Belt not yet recorded")}</Text>
            {belt.error && <Text accessibilityLiveRegion="polite" style={styles.beltCardLabel}>{belt.record ? "Showing your last loaded belt. " : ""}Open Profile → Belts to retry.</Text>}
            <View style={styles.beltDivider} />
            <View style={styles.beltTopRow}><Text style={styles.beltCardLabel}>Student type</Text>
              <View style={styles.studentTypeBadge}><Text style={styles.studentTypeText}>{type}</Text></View>
            </View>
          </View>
          {snapshot.profileStatus === "not-recorded" && <View style={styles.card}>
            <Text style={styles.cardMainTitle}>Profile details not yet recorded</Text>
            <Text style={styles.cardDescription}>Your account can sign in, but no submitted registration profile is available.</Text>
          </View>}
          <View style={styles.card}>
            <View style={styles.packageHeader}><Text style={styles.cardSectionLabel}>Current training package</Text>
              <Text style={[styles.unrecordedBadge, activePackage && styles.activeBadge]}>{paid ? activePackage ? "Active" : packageStatus === "expired" ? "Expired" : "Not started" : "Inactive"}</Text></View>
            {paid && balance ? <>
              <Text style={styles.cardMainTitle}>{paid.offerCode.startsWith("MODULE_1_") ? "Module 1 · Group Classes" : paid.offerCode === "MODULE_2_GROUP_RENEWAL" ? "Module 2 · Group Classes" : paid.offerCode.startsWith("EXPERIENCED_ELITE_") ? "Elite Training" : "Regular Training"}</Text>
              <Text style={styles.cardDescription}>{paid.frequency === 2 ? "Twice" : "Thrice"} a week{paid.program ? ` · ${paid.program === "kyorugi" ? "Kyorugi" : paid.program === "poomsae" ? "Poomsae" : "Mixed Program"}` : ""}</Text>
              <View style={styles.balanceRow}>
                <SessionProgressRing used={balance.used} total={balance.total}>
                  <Text style={styles.balanceNumber}>{balance.used}/{balance.total}</Text><Text style={styles.cardSectionLabel}>used</Text>
                </SessionProgressRing>
                <View style={styles.balanceDetails}>{[["Total sessions", balance.total], ["Sessions used", balance.used], ["Remaining sessions", balance.remaining]].map(([label, value]) =>
                  <View key={String(label)} style={styles.balanceLine}><Text style={styles.balanceLabel}>{label}</Text><Text style={styles.balanceValue}>{value}</Text></View>)}
                </View>
              </View>
              <Text style={styles.cardDescription}>{scheduledClassLabel(paid.offerCode.startsWith("EXPERIENCED_ELITE_") ? "experienced-elite" : "experienced-group")} · {paid.classMinutes === 60 ? "1 hour" : "1.5 hours"} · {paid.includesUniform ? "Uniform included" : "Without uniform"} · {paid.availability === "weekday" ? "Weekday" : "Weekend"}</Text>
              <Text style={styles.cardDescription}>{new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(paid.amountDueCentavos / 100)} · 8 paid + 2 bonus sessions{balance.total > 10 ? ` + ${balance.total - 10} medical-credit ${balance.total - 10 === 1 ? "session" : "sessions"}` : ""}</Text>
              <Text style={styles.validity}>Valid from {formatValidity(paid.startsAt)} until {formatValidity(paid.endsAt)} (Asia/Manila; end exclusive).</Text>
              {!activePackage && <Text style={styles.cardDescription}>{packageStatus === "expired" ? "This package has expired. Its unused balance is retained for your records and is not an active training entitlement." : "This recorded package has not started yet."}</Text>}
            </> : <><Text style={styles.cardMainTitle}>No Active Training</Text>
              <Text style={styles.cardDescription}>Your first training package becomes active after the academy confirms your payment.</Text></>}
          </View>
          {!activePackage && <View style={styles.card}>
            <Text style={styles.cardMainTitle}>Actions Needed</Text>
            <View style={styles.actionRow}><View style={styles.actionIcon}><Ionicons name="time-outline" size={24} color={Palette.warningText} /></View>
              <View style={styles.actionText}><Text style={styles.actionTitle}>{paid ? "Review Your Training" : "Start Your Training"}</Text>
                <Text style={styles.cardDescription}>{paid ? "View your current package, payment history and renewal eligibility in Training." : "Choose your first Group training package and submit a payment claim for administrator review."}</Text></View>
            </View>
            <PrimaryButton label={paid ? "View Training →" : "Open Training →"} variant="gold" style={styles.action}
              onPress={() => router.replace("/training")} />
          </View>}
          <View style={styles.card}>
            <Text style={styles.cardMainTitle}>Next Session</Text>
            <Text style={styles.cardDescription}>Pull down to refresh after schedule changes. Open Schedule for current details and history.</Text>
            {nextSession ? <View style={styles.sessionDetails}>
              <Text style={styles.cardMainTitle}>{scheduledTrainingTitle(nextSession.trainingKind)}</Text>
              <Text style={styles.cardDescription}><Ionicons name="calendar-outline" size={16} /> {new Date(nextSession.startsAt).toLocaleDateString("en-PH", { timeZone: "Asia/Manila", weekday: "short", month: "short", day: "numeric", year: "numeric" })}</Text>
              <Text style={styles.cardDescription}><Ionicons name="time-outline" size={16} /> {new Date(nextSession.startsAt).toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit", hour12: true }).toLowerCase()} – {new Date(nextSession.endsAt).toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit", hour12: true }).toLowerCase()} · Asia/Manila</Text>
              <Text style={styles.cardDescription}><Ionicons name={nextSession.trainingKind === "experienced-elite" ? "person-outline" : "people-outline"} size={16} /> {scheduledClassLabel(nextSession.trainingKind)}{nextSession.program ? ` · ${nextSession.program}` : ""}</Text>
              <Text style={styles.cardDescription}><Ionicons name="person-outline" size={16} /> {nextSession.coachName}</Text>
              <Text style={styles.cardDescription}><Ionicons name="location-outline" size={16} /> {nextSession.areaName}</Text>
              <OutlineButton label="View session details" onPress={() => router.replace({ pathname: "/schedule", params: { date: scheduleDate(nextSession.startsAt) } })} style={styles.action} />
            </View> : <View style={styles.emptySession}><Ionicons name="calendar-outline" size={24} color={Palette.forest} />
              <Text style={[styles.cardMainTitle, styles.centered]}>No Scheduled Session</Text>
              <Text style={[styles.cardDescription, styles.centered]}>No assigned training session is available yet. Your free trial assessment is separate from enrolled training.</Text>
            </View>}
          </View>
          {snapshot.student.studentType === "newly-white-belt" && <ModuleProgressCard userId={userId}
            title="Current Module" compact refreshFromScreen refreshToken={homeRetrievedAt ? Date.parse(homeRetrievedAt) : 0} /> }
        </>}

      </ScrollView>
      <BottomNav activeTab="home" onUnavailableSelection={tab => Alert.alert(
        tab === "training" ? "Training" : tab === "schedule" ? "Schedule" : tab === "notifications" ? "Notifications" : "Profile",
        "This section is not available yet. You can continue using Home or contact the academy for assistance.",
      )} />
    </View>
  );
}

const styles = StyleSheet.create({
  rootContainer: { flex: 1, backgroundColor: Palette.page },
  scrollContent: { paddingHorizontal: Spacing.screenPadding, paddingTop: Spacing.sm, paddingBottom: 60 },
  header: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: Spacing.sm, marginBottom: Spacing.md },
  greeting: { flex: 1, marginRight: Spacing.sm },
  welcomeSubtitle: { fontSize: Typography.fontSize.xs, color: Colors.textSecondary, fontWeight: Typography.fontWeight.medium, marginBottom: 2 },
  welcomeTitle: { fontSize: Typography.fontSize.xxl, fontWeight: Typography.fontWeight.bold, color: Palette.navy, letterSpacing: -0.5 },
  profileBadge: { width: 44, height: 44, borderRadius: BorderRadius.full, backgroundColor: Colors.brandForestGreen, borderWidth: 1.5, borderColor: Colors.brandGold, justifyContent: "center", alignItems: "center" },
  profileLogo: { width: 26, height: 30 },
  beltCard: { backgroundColor: Palette.forest, borderRadius: BorderRadius.card, padding: Spacing.lg, marginBottom: Spacing.base, overflow: "hidden" },
  beltDecoration: { position: "absolute", right: -28, top: -30, width: 116, height: 116, borderRadius: BorderRadius.full, backgroundColor: Colors.brandGold, opacity: 0.16 },
  beltDivider: { height: 1, backgroundColor: Colors.textOnDark, opacity: 0.2, marginVertical: Spacing.base },
  beltTopRow: { flexDirection: "row", flexWrap: "wrap", gap: Spacing.sm, justifyContent: "space-between", alignItems: "center" },
  beltCardLabel: { fontSize: Typography.fontSize.xs, color: "rgba(255, 255, 255, 0.75)", fontWeight: Typography.fontWeight.medium },
  studentTypeBadge: { backgroundColor: "rgba(255, 255, 255, 0.15)", paddingHorizontal: 10, paddingVertical: 3, borderRadius: BorderRadius.full },
  studentTypeText: { fontSize: Typography.fontSize.sm, color: Colors.textOnDark, fontWeight: Typography.fontWeight.semibold },
  beltName: { fontSize: Typography.fontSize.xl, fontWeight: Typography.fontWeight.bold, color: Colors.textOnDark, marginTop: Spacing.sm },
  card: { backgroundColor: Colors.cardBackground, borderRadius: BorderRadius.card, padding: Spacing.base, borderWidth: 1, borderColor: Palette.divider, marginBottom: Spacing.base },
  cardSectionLabel: { fontSize: Typography.fontSize.xs, color: Colors.textSecondary, fontWeight: Typography.fontWeight.semibold, marginBottom: Spacing.xs },
  cardMainTitle: { fontSize: Typography.fontSize.lg, fontWeight: Typography.fontWeight.bold, color: Palette.navy },
  cardDescription: { fontSize: Typography.fontSize.sm, color: Colors.textSecondary, marginTop: 2, lineHeight: Typography.lineHeight.normal },
  action: { marginTop: Spacing.base },
  packageHeader: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: Spacing.sm, marginBottom: Spacing.sm },
  unrecordedBadge: { fontSize: Typography.fontSize.xs, color: Colors.textSecondary, borderWidth: 1, borderColor: Palette.divider, borderRadius: BorderRadius.full, paddingHorizontal: Spacing.sm, paddingVertical: Spacing.xs, backgroundColor: Palette.page },
  activeBadge: { color: Palette.forest, backgroundColor: Palette.successSurface, borderColor: Palette.successSurface },
  balanceRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: Spacing.base, marginVertical: Spacing.base },
  balanceNumber: { color: Palette.navy, fontSize: Typography.fontSize.xl, fontWeight: "700" }, balanceDetails: { flexGrow: 1, flexBasis: 150 },
  balanceLine: { flexDirection: "row", justifyContent: "space-between", gap: Spacing.sm, paddingVertical: Spacing.sm, borderBottomWidth: 1, borderBottomColor: Palette.divider },
  balanceLabel: { color: Colors.textSecondary, fontSize: Typography.fontSize.xs, flex: 1 }, balanceValue: { color: Palette.navy, fontWeight: "700", fontSize: Typography.fontSize.sm },
  validity: { color: Colors.textSecondary, fontSize: Typography.fontSize.xs, lineHeight: Typography.lineHeight.tight, marginTop: Spacing.sm },
  emptySession: { marginTop: Spacing.base, borderWidth: 1, borderColor: Palette.divider, backgroundColor: Palette.page, borderRadius: BorderRadius.card, padding: Spacing.lg, alignItems: "center", gap: Spacing.sm },
  sessionDetails: { marginTop: Spacing.base, gap: Spacing.sm },
  centered: { textAlign: "center" }, timeline: { marginTop: Spacing.base },
  timelineItem: { flexDirection: "row", gap: Spacing.md }, timelineRail: { width: 24, alignItems: "center" },
  timelineDot: { width: 24, height: 24, borderWidth: 1, borderColor: Palette.divider, borderRadius: BorderRadius.full, alignItems: "center", justifyContent: "center", backgroundColor: Palette.card },
  timelineFirst: { backgroundColor: Colors.brandGold, borderColor: Colors.brandGold }, timelineNumber: { fontSize: Typography.fontSize.xs, color: Palette.navy, fontWeight: "700" },
  timelineLine: { width: 1, minHeight: 24, flex: 1, backgroundColor: Palette.divider }, timelineText: { flex: 1, paddingBottom: Spacing.base },
  moduleTitle: { color: Colors.textSecondary, fontSize: Typography.fontSize.sm, lineHeight: Typography.lineHeight.normal }, moduleFirst: { color: Palette.navy, fontWeight: "600" },
  moduleDescription: { fontSize: Typography.fontSize.xs, color: Colors.textSecondary, lineHeight: Typography.lineHeight.tight, marginTop: Spacing.xs },
  actionRow: { flexDirection: "row", gap: Spacing.md, marginTop: Spacing.base }, actionIcon: { width: 40, height: 44, backgroundColor: Palette.warningSurface, borderRadius: BorderRadius.input, alignItems: "center", justifyContent: "center" },
  actionText: { flex: 1 }, actionTitle: { fontSize: Typography.fontSize.sm, fontWeight: "700", color: Palette.navy },
});
