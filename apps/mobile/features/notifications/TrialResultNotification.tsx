import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Modal, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import type { StudentFreeTrialResult } from "@oak/shared";
import { OutlineButton } from "../../components/OutlineButton";
import { RegistrationColors as Palette, Spacing, Typography } from "../../constants/theme";
import { api } from "../../lib/api";
import { NotificationCard, NotificationEmpty, notificationStyles } from "./NotificationCards";

const skills = [
  ["basicTechniques", "Basic Techniques"], ["balanceAndCoordination", "Balance and Coordination"],
  ["flexibility", "Flexibility"], ["focusAndDiscipline", "Focus and Discipline"],
  ["physicalEndurance", "Physical Endurance"],
] as const;
const ratings = ["Needs Significant Improvement", "Needs Improvement", "Satisfactory", "Good", "Excellent"];
const recommendations = {
  MODULE_1_TO_3: "Modules 1–3, starting with Module 1",
  REGULAR_TRAINING: "Regular Training (Group Class)",
  ELITE_TRAINING: "Elite Training (One-on-One Private Coaching)",
};

type State = { assessment: StudentFreeTrialResult | null; busy: boolean; error: boolean };

/** Loads only the current student's feedback and keeps it in screen memory. */
export function useTrialResult(userId: string) {
  const [state, setState] = useState<State>({ assessment: null, busy: true, error: false });
  const request = useRef<object | null>(null);
  const load = useCallback(async () => {
    if (request.current) return;
    const operation = {};
    request.current = operation;
    setState(previous => ({ ...previous, busy: true, error: false }));
    try {
      const data = await api.request("/student/free-trial-result", "GET") as {
        studentId: string; assessment: StudentFreeTrialResult | null;
      };
      if (data.studentId !== userId) throw new Error("Unexpected student result.");
      if (request.current === operation) setState({ assessment: data.assessment, busy: false, error: false });
    } catch {
      if (request.current === operation) setState(previous => ({ ...previous, busy: false, error: true }));
    } finally {
      if (request.current === operation) request.current = null;
    }
  }, [userId]);
  useEffect(() => {
    void load();
    return () => { request.current = null; };
  }, [load]);
  return { ...state, load };
}

/** Shows the result-ready card and its reopenable assessment details. */
export function TrialResultNotification({ state, now }: { state: ReturnType<typeof useTrialResult>; now: number }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const assessment = state.assessment;
  const deadline = assessment ? Date.parse(assessment.enrollmentDeadline) : 0;
  const remaining = Math.max(0, deadline - now);
  const hours = Math.ceil(remaining / 3_600_000);
  const days = Math.ceil(remaining / 86_400_000);
  return <>
    {state.busy && !assessment && <View style={notificationStyles.card} accessibilityLiveRegion="polite">
      <ActivityIndicator color={Palette.forest} /><Text style={notificationStyles.body}>Checking for your trial result…</Text>
    </View>}
    {state.error && <View style={notificationStyles.card} accessibilityLiveRegion="polite">
      <Text style={notificationStyles.body}>Could not load your Free Trial assessment.</Text>
      <OutlineButton label="Retry assessment" onPress={() => void state.load()} />
    </View>}
    {!state.busy && !state.error && !assessment && <NotificationEmpty title="No assessment results yet" body="Your Free Trial assessment will appear here when the academy records your result." />}
    {assessment && !assessment.enrolled && !state.error && <View style={[notificationStyles.card, styles.deadlineCard]}>
      <Text style={notificationStyles.heading}>Enrollment deadline</Text>
      <Text style={notificationStyles.body}>{new Date(deadline).toLocaleString("en-PH", {
        timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short",
      })} (Manila)</Text>
      <Text style={notificationStyles.body}>{remaining > 0
        ? hours <= 24 ? `${hours} ${hours === 1 ? "hour" : "hours"} left` : `${days} days left`
        : "The enrollment deadline has passed."}</Text>
      {remaining > 0 && <OutlineButton label="Start enrollment" style={styles.enrollmentAction} onPress={() => {
        setOpen(false);
        router.replace("/training");
      }} />}
    </View>}
    {assessment && <NotificationCard title="Assessment results ready" createdAt={assessment.approvedAt}
      icon="clipboard-outline" action="See result" onPress={() => setOpen(true)}>
      <Text style={notificationStyles.body}>Your registration was approved. Review your ratings and training recommendation.</Text>
    </NotificationCard>}
    <Modal visible={open && !!assessment} onRequestClose={() => setOpen(false)} animationType="slide">
      <SafeAreaView style={styles.page} accessibilityViewIsModal>
        {assessment && <ScrollView contentContainerStyle={styles.content}>
          <Text style={styles.title} accessibilityRole="header">Assessment results</Text>
          <Text style={styles.section} accessibilityRole="header">Strengths</Text>
          <View style={notificationStyles.card}>{skills.map(([key, label]) => <View key={key} style={styles.ratingRow}>
            <Text style={notificationStyles.heading}>{label}</Text>
            <Text style={notificationStyles.body}>{assessment.result[key]} / 5 · {ratings[assessment.result[key] - 1]}</Text>
          </View>)}</View>
          <Text style={styles.section} accessibilityRole="header">Needs improvement</Text>
          <Text style={notificationStyles.body}>{assessment.result.needsImprovement}</Text>
          <Text style={styles.section} accessibilityRole="header">Recommended training</Text>
          <Text style={notificationStyles.body}>{recommendations[assessment.result.recommendedTraining]}</Text>
        </ScrollView>}
        <View style={styles.footer}><OutlineButton label="Close result" onPress={() => setOpen(false)} /></View>
      </SafeAreaView>
    </Modal>
  </>;
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: Palette.page },
  content: { padding: Spacing.screenPadding, gap: Spacing.sm },
  title: { color: Palette.navy, fontSize: Typography.fontSize.xl, fontWeight: "700" },
  section: { color: Palette.navy, fontSize: Typography.fontSize.base, fontWeight: "700", marginTop: Spacing.md },
  deadlineCard: { backgroundColor: Palette.warningSurface },
  ratingRow: { paddingVertical: Spacing.sm },
  enrollmentAction: { marginTop: Spacing.md },
  footer: { padding: Spacing.screenPadding, backgroundColor: Palette.card },
});
