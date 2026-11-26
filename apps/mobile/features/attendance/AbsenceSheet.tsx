import { scheduledTrainingTitle } from "../schedule/training-presentation";
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, ActivityIndicator, KeyboardAvoidingView, Modal, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { OwnAttendanceSession } from "@oak/shared";
import { TextField } from "../../components/TextField";
import { PrimaryButton } from "../../components/PrimaryButton";
import { OutlineButton } from "../../components/OutlineButton";
import { UploadTile } from "../registration/components/UploadTile";
import { RegistrationColors as Palette, Colors } from "../../constants/theme";
import { absenceApi } from "../../lib/absence-api";
import { absenceEvidenceApi } from "../../lib/absence-evidence-api";
import { createOperationId } from "../../lib/operation-id";
import { pickRegistrationImage } from "../registration/image-picker";
import { createAbsenceFormState } from "./absence-form-state";
import { absenceOutcome } from "./absence-outcome";
import { SupportingEvidence } from "./SupportingEvidence";

const gateway = { ...absenceApi, ...absenceEvidenceApi };
/**
 * Own absence reason sheet matching profile.png, with actual private upload and immutable retry intents.
 * @param props Verified owner, selected own row, close and successful-submit refresh callbacks.
 * @returns Accessible keyboard/safe-area sheet; no private text/image reference survives account unmount.
 * @remarks Images are optional. No PDF/medical qualification/current-package refund or notification promise.
 */
export function AbsenceSheet({ userId, row, historyRequestId, onClose, onSubmitted }: { userId: string; row: OwnAttendanceSession; historyRequestId?: string; onClose: () => void; onSubmitted: () => void }) {
  const insets = useSafeAreaInsets();
  const controller = useMemo(() => createAbsenceFormState(userId, row, gateway, createOperationId, Date.now, historyRequestId), [userId, row, historyRequestId]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const [picking, setPicking] = useState(false); const [pickError, setPickError] = useState(""); const [now, setNow] = useState(Date.now());
  const active = useRef(true); const pickingLock = useRef(false); const announced = useRef<string | null>(null);
  useEffect(() => { active.current = true; controller.activate(); if (row.request || historyRequestId) void controller.history();
    return () => { active.current = false; controller.dispose(); }; }, [controller, row.request, historyRequestId]);
  useEffect(() => { if (state.error) AccessibilityInfo.announceForAccessibility(state.error); }, [state.error]);
  useEffect(() => { if (state.receipt && announced.current !== state.receipt.requestId) { announced.current = state.receipt.requestId; onSubmitted(); AccessibilityInfo.announceForAccessibility("Absence reason submission confirmed. Refresh history to see its current decision."); } }, [state.receipt, onSubmitted]);
  useEffect(() => { if (state.retryAt <= Date.now()) return; setNow(Date.now()); const timer = setInterval(() => { setNow(Date.now()); if (Date.now() >= state.retryAt) clearInterval(timer); }, 1000); return () => clearInterval(timer); }, [state.retryAt]);
  const seconds = Math.max(0, Math.ceil((state.retryAt - now) / 1000)); const busy = !!state.busy || picking; const disabled = busy || seconds > 0;
  const outcome = absenceOutcome(row, state.detail, !!historyRequestId);
  const readOnly = !outcome.canSubmit || !!state.receipt || state.blocked;
  async function pick() {
    if (disabled || pickingLock.current || readOnly || state.unknownUpload || state.unknownSubmit || state.evidence) return;
    pickingLock.current = true; setPicking(true); setPickError("");
    try { const image = await pickRegistrationImage(); if (active.current && image) controller.select(image); }
    catch { if (active.current) setPickError("Choose a readable JPG or PNG between 5 KiB and 5 MiB, at least 400 × 400 pixels."); }
    finally { pickingLock.current = false; if (active.current) setPicking(false); }
  }
  async function close() {
    if (busy || state.unknownSubmit || state.unknownUpload) return;
    if (!state.receipt && state.image && state.evidence) await controller.remove();
    if (active.current) onClose();
  }
  const detail = state.detail;
  return <Modal visible transparent animationType="slide" onRequestClose={() => { void close(); }}>
    <KeyboardAvoidingView style={[styles.overlay, { paddingTop: insets.top + 16 }]} behavior={Platform.OS === "ios" ? "padding" : "height"}>
      <View style={[styles.sheet, { paddingBottom: insets.bottom + 16, paddingLeft: insets.left + 20, paddingRight: insets.right + 20 }]} accessibilityViewIsModal>
        <View style={styles.header}><Text style={styles.title} accessibilityRole="header">{readOnly ? "Absence reason" : row.request ? "Resubmit absence reason" : "Submit absence reason"}</Text>
          <OutlineButton label="Close" style={styles.close} disabled={busy || state.unknownSubmit || state.unknownUpload} onPress={() => { void close(); }} /></View>
        <ScrollView style={styles.scroll} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
          <Text style={styles.body}>{readOnly ? "Your submitted absence reason and Admin feedback are private." : "Explain why you missed this session. Supporting images are optional and private."}</Text>
          <View style={styles.card}><Text style={styles.heading}>{scheduledTrainingTitle(row.trainingKind)} · {state.detail?.mark ?? row.mark}</Text>
            <Text style={styles.small}>{new Date(row.startsAt).toLocaleString("en-PH", { timeZone: "Asia/Manila", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true })} · Manila</Text>
            <Text style={styles.small}>Coach: {row.coachName}</Text></View>
          {(state.error || pickError) && <View style={styles.warning} accessibilityLiveRegion="polite"><Text style={styles.body}>{state.error ?? pickError}</Text></View>}
          {state.blocked && !!state.text && <View style={styles.card}><Text style={styles.heading}>Your unsent draft</Text>
            <Text selectable style={styles.body}>{state.text}</Text><Text style={styles.small}>Copy your draft before closing, then refresh Attendance to check the current record.</Text></View>}
          {state.receipt && <View style={styles.success}><Text style={styles.heading}>Submission received</Text><Text style={styles.body}>Your absence reason was received. Refresh absence reason history below to see its current decision.</Text></View>}
          {(row.request || state.detail || historyRequestId) && <View style={outcome.tone === "success" ? styles.success : outcome.tone === "warning" ? styles.warning : styles.card} accessibilityLiveRegion="polite"><Text style={styles.heading}>{outcome.title}</Text><Text style={styles.body}>{outcome.message}</Text>
            {state.detail?.medicalCreditState === "Void" && <Text style={styles.small}>The previous medical credit was voided after an attendance correction. It cannot be used for renewal.</Text>}</View>}
          {(busy || seconds > 0) && <View style={styles.progress} accessibilityLiveRegion="polite">{busy && <ActivityIndicator color={Palette.forest} />}<Text style={styles.body}>{picking ? "Opening image picker…" : state.busy ?? `Retry available in ${seconds}s`}</Text></View>}
          {!readOnly && <>
            <TextField label="Your absence reason" value={state.text} onChangeText={controller.text} multiline maxLength={500} textAlignVertical="top" autoCapitalize="sentences"
              style={{ minHeight: 140, flex: 1, fontSize: 16, lineHeight: 24, color: Palette.navy, paddingVertical: 12 }}
              disabled={disabled || state.unknownSubmit} accessibilityLabel="Your absence reason, up to 500 characters" placeholder="Explain why you were unable to attend"
              helperText={`${state.text.length}/500 characters`} />
            <Text style={styles.heading}>Supporting image (optional)</Text>
            <UploadTile title={state.image ? "Selected supporting image" : "Attach supporting image"} selectedUri={state.image?.uri}
              description="JPG or PNG · 5 KiB–5 MiB · at least 400 × 400 pixels" disabled={disabled || state.unknownUpload || state.unknownSubmit || !!state.evidence}
              onPress={() => { void pick(); }} />
            {state.evidence?.state === "Ready" && <Text style={styles.small}>Uploaded securely. This image will be attached when you submit.</Text>}
            {state.evidence?.state === "Unavailable" && <Text style={styles.small}>This image cannot be used. Remove it before choosing another image.</Text>}
            {state.evidence?.state === "CleanupPending" && <View style={styles.warning}><Text style={styles.body}>The image is excluded from this absence reason. Private cleanup is pending; retry cleanup after two minutes.</Text>
              <OutlineButton label="Retry image cleanup" disabled={disabled} onPress={() => { void controller.remove(); }} /></View>}
            {state.unknownUpload && <View style={styles.warning}><Text style={styles.body}>The image result is not confirmed. Check its original result or retry the same upload; do not choose another image yet.</Text>
              <OutlineButton label="Check original image upload" disabled={disabled} onPress={() => { void controller.recoverUpload(); }} /></View>}
            {state.image && state.evidence?.state !== "Ready" && <PrimaryButton label={state.unknownUpload ? "Retry original image upload" : "Upload supporting image"} variant="forest" disabled={disabled || state.unknownSubmit || state.evidence?.state === "Unavailable" || state.evidence?.state === "CleanupPending"} onPress={() => { void controller.upload(); }} />}
            {(state.image || state.unknownUpload) && <OutlineButton label="Remove supporting image" disabled={disabled || state.unknownSubmit} onPress={() => { void controller.remove(); }} />}
            {state.unknownSubmit && <View style={styles.warning}><Text style={styles.body}>Submission is not confirmed. Your original absence reason is locked for safe recovery.</Text>
              <OutlineButton label="Check original submission" disabled={disabled} onPress={() => { void controller.recoverSubmit(); }} /></View>}
            <PrimaryButton label={seconds ? `Retry in ${seconds}s` : state.unknownSubmit ? "Retry original submission" : "Submit absence reason"} variant="forest"
              disabled={disabled || (!state.unknownSubmit && !state.text.trim())} onPress={() => { void controller.submit(); }} />
          </>}
          {(row.request || state.receipt || historyRequestId) && <>
            <Text style={styles.heading} accessibilityRole="header">Absence reason history</Text>
            <OutlineButton label="Refresh absence reason history" disabled={disabled} onPress={() => { void controller.history(false, true); }} />
            {detail?.request.supersededAt && <Text style={styles.small}>This absence reason belongs to an earlier attendance state and is retained as history.</Text>}
            {detail?.history.map(item => <View style={styles.card} key={item.id}>
              <Text style={styles.heading}>Version {item.version} · {item.state}{item.supersededAt ? " · Previous attendance state" : ""}</Text>
              <Text style={styles.body}>{item.explanation}</Text>{item.evidence && <SupportingEvidence key={`${userId}:${item.evidence.id}`} userId={userId} evidence={item.evidence} />}
              {item.decision && <Text style={styles.body}>Admin feedback: {item.decision.reason}</Text>}
              {item.state === "Rejected" && !item.supersededAt && outcome.canSubmit && readOnly && <Text style={styles.small}>Close this sheet and choose View reason / resubmit to send a new version.</Text>}
              {item.state === "Approved" && <Text style={styles.small}>This is the saved decision for this version. Current credit availability is shown separately; approval never refunds the current package.</Text>}
            </View>)}
            {detail?.nextCursor && <OutlineButton label="Load earlier absence reasons" disabled={disabled} onPress={() => { void controller.history(true, true); }} />}
            {!detail && !busy && <Text style={styles.small}>Load history to see the current review state and previous versions.</Text>}
          </>}
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  </Modal>;
}
const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: "rgba(7,26,36,0.55)", justifyContent: "flex-end" },
  // A bounded sheet gives ScrollView a viewport; maxHeight alone left Android content sizing ambiguous.
  sheet: { height: "92%", flexShrink: 1, minHeight: 0, backgroundColor: Palette.card, borderTopLeftRadius: 12, borderTopRightRadius: 12, paddingTop: 20 },
  header: { flexDirection: "row", flexShrink: 0, gap: 12, alignItems: "center", paddingBottom: 16 }, title: { flex: 1, minWidth: 0, fontSize: 20, fontWeight: "600", color: Palette.navy },
  // OutlineButton is full width by default; the header needs an intrinsic-width action beside its wrapping title.
  close: { width: "auto", flexShrink: 0, minWidth: 72, paddingHorizontal: 16 }, scroll: { flex: 1, minHeight: 0 },
  content: { gap: 16, paddingBottom: 16 }, body: { color: Palette.navy, fontSize: 14, lineHeight: 22 }, small: { color: Colors.textSecondary, fontSize: 12, lineHeight: 18 },
  heading: { color: Palette.navy, fontSize: 16, fontWeight: "600", lineHeight: 24 }, card: { backgroundColor: Palette.page, padding: 16, borderRadius: 8, gap: 8 },
  warning: { backgroundColor: Palette.warningSurface, borderRadius: 8, padding: 12, gap: 12 }, success: { backgroundColor: Palette.successSurface, borderRadius: 8, padding: 12, gap: 8 }, progress: { flexDirection: "row", gap: 12, alignItems: "center" },
});
