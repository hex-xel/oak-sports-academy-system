import {CompletedModuleTraining} from "./CompletedModuleTraining";
import React, { useCallback, useEffect, useState } from "react";
import { AccessibilityInfo, ActivityIndicator, Alert, Image, KeyboardAvoidingView, Modal, Platform,
  RefreshControl, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import { Ionicons } from "@expo/vector-icons";
import type { EnrollmentProgram, PaymentDestinationSnapshot } from "@oak/shared";
import { formatPhpAmountDraft, formatPhpAmountEdit } from "@shared/php-amount-input";
import { Colors, Typography, Spacing, BorderRadius, RegistrationColors as Palette } from "../../constants/theme";
import { PAYMENT_DESTINATIONS } from "../../constants/payment-destinations";
import { PrimaryButton } from "../../components/PrimaryButton";
import { OutlineButton } from "../../components/OutlineButton";
import { TextField } from "../../components/TextField";
import { BottomNav } from "../../components/BottomNav";
import { useTraining } from "./useTraining";
import { matchesPaymentDestination } from "./destination-match";
import { TrainingChoices, type TrainingStage } from "./TrainingChoices";
import { offersForFormat, isEliteOffer, offerTrainingTitle, type TrainingFormat } from "./offer-presentation";
import { PaymentReceiptUpload } from "./PaymentReceiptUpload";
import { ProfileDetailHeader } from "../profile/ProfileDetailHeader";
import { ModuleProgressCard } from "./ModuleProgressCard";
import {ModuleChecklistResults} from "./ModuleChecklistResults";
import { RenewalTraining } from "./RenewalTraining";
import { PaymentReceiptViewer } from "./PaymentReceiptViewer";

declare const __DEV__: boolean;
const bundled: PaymentDestinationSnapshot = { mode: PAYMENT_DESTINATIONS.mode,
  gcash: PAYMENT_DESTINATIONS.gcash, qrPh: PAYMENT_DESTINATIONS.qr_ph };
const money = (value: number) => `₱${(value / 100).toLocaleString("en-PH", { minimumFractionDigits: value % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const offerTitle = (offer: { offerCode: string }) => offerTrainingTitle(offer.offerCode);

/** Approved summary row; wraps at large text sizes instead of clipping values. */
function SummaryRow({ label, value }: { label: string; value: string }): React.JSX.Element {
  return <View style={styles.summaryRow}><Text style={styles.summaryKey}>{label}</Text><Text style={styles.summaryValue}>{value}</Text></View>;
}

/**
 * Render enabled own-account first enrollment using the approved Training cards/payment layout.
 * @param userId Current verified account UUID; parent keys this screen by account.
 * @returns Eligible choices, immutable checkout, matching QR, Pending receipt and own history.
 * @remarks Safe recovery preserves inputs; ambiguous submissions lock their original
 * operation. Receipt image evidence is required for new claims; settlement remains manual.
 */
export function StudentTraining({ userId, onCloseHistory }: { userId: string; onCloseHistory?: () => void }): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const state = useTraining(userId);
  const [progressRefresh, setProgressRefresh] = useState(0);
  const [showCompletedTraining,setShowCompletedTraining]=useState(false);
  const [completedChoiceLocked,setCompletedChoiceLocked]=useState(false);
  const refreshPathway=useCallback(()=>setProgressRefresh(value=>value+1),[]);
  const [currentProgram,setCurrentProgram]=useState<EnrollmentProgram|null>(null);
  const [hasModuleHistory,setModuleHistory]=useState(false);
  const [stage, setStage] = useState<TrainingStage>("tracks");
  const [showHistory, setHistoryOnly] = useState(false);
  const historyOnly = !!onCloseHistory || showHistory;
  const [selectedOfferId, setSelectedOfferId] = useState<string | null>(null);
  const [trainingFormat,setTrainingFormat] = useState<TrainingFormat>("GROUP");
  const [frequency, setFrequency] = useState<2 | 3>(2);
  const [availability, setAvailability] = useState<"weekday" | "weekend">("weekday");
  const [program, setProgram] = useState<EnrollmentProgram | null>(null);
  const [amount, setAmount] = useState("");
  const [amountTouched, setAmountTouched] = useState(false);
  const [amountWarning, setAmountWarning] = useState<string | null>(null);
  const [reference, setReference] = useState("");
  const [receiptId, setReceiptId] = useState<string | null>(null); const [receiptBusy, setReceiptBusy] = useState(false);
  const [validation, setValidation] = useState<{ amount?: string; reference?: string }>({});
  const [showReceipt, setShowReceipt] = useState(false);
  const offers = state.catalog?.offers ?? [];
  const formatOffers = offersForFormat(offers,trainingFormat);
  const selected = formatOffers.find(offer => offer.id === selectedOfferId) ?? (formatOffers.length === 1 ? formatOffers[0] : undefined);
  const checkout = state.checkout;
  const amountDraft = formatPhpAmountDraft(amount);
  const amountError = amountDraft.error ?? (checkout && amountDraft.centavos !== checkout.amountDueCentavos ? `Enter exactly ${money(checkout.amountDueCentavos)}.` : null);
  const pending = state.history?.items.find(item => item.status === "Pending");
  const confirmed = state.history?.items.some(item => item.status === "Confirmed");
  const busy = state.busy !== null;
  const uncertainPayment = state.uncertain === "payment";
  const expiredDeadline = state.catalog?.expiredEnrollmentDeadlineAt;
  const paymentLocked = busy || uncertainPayment || receiptBusy || Boolean(expiredDeadline);
  const destination = checkout?.destination ?? state.catalog?.destination ?? null;
  const development = typeof __DEV__ !== "undefined" && __DEV__;
  const destinationReady = matchesPaymentDestination(destination, bundled, development) &&
    matchesPaymentDestination(state.catalog?.destination ?? null, bundled, development);
  const canStart = state.loaded && state.historyFresh && Boolean(state.history) && !busy && !pending && !confirmed && !expiredDeadline && Boolean(selected) && destinationReady;
  const chooseDisabled = Boolean(expiredDeadline) || busy || Boolean(state.uncertain) || Boolean(checkout) || Boolean(pending) || Boolean(confirmed);

  useEffect(() => {
    setReceiptId(null); setReceiptBusy(false);
    if (checkout) { setAmount(formatPhpAmountDraft((checkout.amountDueCentavos / 100).toFixed(2)).display); setAmountTouched(false); setAmountWarning(null); setReference(""); setValidation({}); }
  }, [checkout?.id]);
  useEffect(() => {
    if (state.receipt) { setShowReceipt(true); AccessibilityInfo.announceForAccessibility(`Payment ${state.receipt.status}.`); }
  }, [state.receipt?.id]);
  useEffect(() => { if (state.error) AccessibilityInfo.announceForAccessibility(state.error); }, [state.error]);

  const refreshTraining = () => {
    if (busy || receiptBusy) return;
    setProgressRefresh(value => value + 1);
    void state.refresh();
  };

  const proceed = () => {
    if (!selected || !canStart || (selected.studentType === "experienced" && !program)) return;
    void state.createCheckout({ offerId: selected.id, offerVersion: selected.version, frequency, availability,
      ...(selected.studentType === "experienced" && program ? { program } : {}) });
  };
  const submit = () => {
    if (!checkout || busy || receiptBusy || pending || confirmed) return;
    if (uncertainPayment) { void state.submit({ method: "qr_ph", amountSentCentavos: checkout.amountDueCentavos, reference, ...(receiptId ? { receiptId } : {}) }); return; }
    if (expiredDeadline) return;
    if (!receiptId) { AccessibilityInfo.announceForAccessibility("Upload your receipt image before submitting payment."); return; }
    const centavos = amountDraft.centavos;
    const trimmed = reference.trim();
    const errors = {
      ...(amountError ? { amount: amountError } : {}),
      ...(!/^[\x20-\x7e]{1,100}$/.test(trimmed) ? { reference: "Enter 1–100 letters, numbers or symbols from your payment reference." } : {}),
    };
    setValidation(errors);
    if (Object.keys(errors).length || centavos === null) { AccessibilityInfo.announceForAccessibility("Check the payment amount and reference."); return; }
    void state.submit({ method: "qr_ph", amountSentCentavos: centavos, reference: trimmed, receiptId });
  };

  return <View style={[styles.root, { paddingTop: onCloseHistory ? 0 : insets.top }]}>
    {onCloseHistory
      ? <ProfileDetailHeader title="Payment History" onBack={onCloseHistory} disabled={busy || receiptBusy} />
      : <StatusBar style="dark" />}
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === "ios" ? "padding" : "height"}>
      <ScrollView key={historyOnly ? "history" : pending ? "pending" : checkout?.id ?? stage}
        keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.content, onCloseHistory && {
          paddingLeft: insets.left + Spacing.screenPadding, paddingRight: insets.right + Spacing.screenPadding,
          paddingBottom: insets.bottom + Spacing.xxl,
        }]}
        refreshControl={<RefreshControl refreshing={state.busy === "loading" && state.loaded} onRefresh={refreshTraining}
          tintColor={Colors.brandForestGreen} colors={[Colors.brandForestGreen]} />}>
        {!onCloseHistory && (historyOnly || ((!pending && !confirmed) && (checkout || stage !== "tracks"))) && <TouchableOpacity
          style={styles.back} disabled={busy || receiptBusy || (uncertainPayment && !historyOnly)} accessibilityRole="button" accessibilityLabel="Back"
          accessibilityState={{ disabled: busy || receiptBusy || (uncertainPayment && !historyOnly) }}
          onPress={() => {
            if (historyOnly) setHistoryOnly(false);
            else if (checkout) { state.changeChoices(); setStage("details"); }
            else setStage(stage === "path" || offers[0]?.studentType === "experienced" ? "tracks" : "path");
          }}><Ionicons name="chevron-back" size={18} color={Palette.forest} /><Text style={styles.backText}>Back</Text></TouchableOpacity>}
        {!onCloseHistory && <View style={styles.header}><View style={styles.flex}>
          <Text style={styles.title} accessibilityRole="header"
            accessibilityActions={[{ name: "refresh", label: "Refresh training and payment history" }]}
            onAccessibilityAction={event => { if (event.nativeEvent.actionName === "refresh") refreshTraining(); }}>{historyOnly ? "Payment history" : checkout && !pending && !confirmed ? "Payment"
            : pending || confirmed || stage === "tracks" ? "Training" : stage === "path" ? "Module (1–3)"
            : offers[0]?.studentType === "experienced" ? trainingFormat === "ELITE" ? "Elite Training" : "Regular Training" : "Module 1"}</Text>
          {!historyOnly && !checkout && <Text style={styles.body}>{confirmed ? currentProgram ? `Current confirmed program · ${currentProgram==="mixed"?"Mixed":currentProgram==="kyorugi"?"Kyorugi":"Poomsae"}` : "Your training records and current package" : !offers[0] ? "Training enrollment" : offers[0].studentType === "experienced"
            ? stage === "tracks" ? "Experienced Student · Choose an available training format." : trainingFormat === "ELITE" ? "Experienced Student · One-on-One Private Coaching" : "Experienced Student · Group Classes"
            : "Newly White Belt · Group Classes only. Start with Modules 1–3."}</Text>}
        </View></View>}

        {!state.loaded && !state.error && <View style={styles.card} accessibilityState={{ busy: true }} accessibilityLiveRegion="polite">
          <ActivityIndicator color={Colors.brandForestGreen} /><Text style={styles.body}>Loading training and payment history…</Text>
        </View>}
        {state.error && <View style={[styles.card, styles.errorCard]} accessibilityLiveRegion="polite">
          <Text style={styles.cardTitle}>Could not complete the request</Text><Text style={styles.body}>{state.error}</Text>
          {state.history && !state.historyFresh && <Text style={styles.body}>Showing your last loaded history. Refresh before starting a new claim.</Text>}
          <OutlineButton label={state.busy === "loading" ? "Retrying…" : "Retry loading training"} disabled={busy || receiptBusy} onPress={refreshTraining} style={styles.action} />
        </View>}
        {state.catalogError && <View style={styles.card}><Text style={styles.cardTitle}>First enrollment unavailable</Text>
          <Text style={styles.body}>{state.catalogError}</Text></View>}

        {!historyOnly && expiredDeadline && <View style={[styles.card, styles.errorCard]} accessibilityLiveRegion="polite">
          <Text style={styles.cardTitle}>Enrollment deadline passed</Text>
          <Text style={styles.body}>Your payment deadline was {new Intl.DateTimeFormat("en-PH", {
            dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Manila",
          }).format(new Date(expiredDeadline))} (Manila). Contact the academy if you already paid or need help.</Text>
        </View>}

        {!historyOnly&&showCompletedTraining&&<Modal visible animationType="slide" onRequestClose={()=>{if(!completedChoiceLocked)setShowCompletedTraining(false);}}>
          <View style={{flex:1,backgroundColor:Palette.page,paddingTop:insets.top}}><ScrollView contentContainerStyle={{padding:Spacing.base,gap:Spacing.base,paddingBottom:insets.bottom+Spacing.lg}}>
            <OutlineButton label="Back to Training" disabled={completedChoiceLocked} onPress={()=>setShowCompletedTraining(false)}/>
            <Text style={styles.title} accessibilityRole="header">Training</Text>
            <CompletedModuleTraining userId={userId} onPreferenceSaved={refreshPathway} onLockChange={setCompletedChoiceLocked}/>
          </ScrollView></View>
        </Modal>}
        {!historyOnly && <ModuleProgressCard userId={userId} refreshToken={progressRefresh} showApplication={!currentProgram} historical={!!currentProgram} onHistoryChange={setModuleHistory} refreshFromScreen onProceedRegular={()=>setShowCompletedTraining(true)} />}
        {!historyOnly && <ModuleChecklistResults userId={userId} refreshToken={progressRefresh} onPreferenceSaved={refreshPathway}/>}
        <RenewalTraining key={userId} userId={userId} refreshToken={progressRefresh} historyOnly={historyOnly} showBeltApplication={!hasModuleHistory} onCurrentProgramChange={setCurrentProgram}/>

        {!historyOnly && pending && <View style={styles.card} accessibilityLiveRegion="polite">
          <Text style={styles.section}>CURRENT PAYMENT</Text><Text style={styles.cardTitle}>Pending administrator review</Text>
          <Text style={styles.body}>Your payment claim is recorded. Enrollment and your training package start only after administrator confirmation.</Text>
          <SummaryRow label="Amount" value={money(pending.amountSentCentavos)} /><SummaryRow label="Reference" value={pending.reference} />
          <PrimaryButton label="Check payment status" variant="forest" loading={state.busy === "loading"} loadingLabel="Checking payment status…"
            disabled={busy || receiptBusy} style={styles.action} onPress={refreshTraining} />
        </View>}
        {!historyOnly && confirmed && !pending && <View style={styles.card}><Text style={styles.cardTitle}>First enrollment payment confirmed</Text>
          <Text style={styles.body}>Your payment is confirmed. Open Home to view your recorded package, validity and session balance, or View payment history for the receipt. A training session will be assigned separately.</Text></View>}

        {!historyOnly && state.uncertain === "checkout" && <View style={styles.card} accessibilityLiveRegion="polite"><Text style={styles.cardTitle}>Check the original enrollment summary</Text><Text style={styles.body}>The response was not confirmed. Your original package and choices are preserved; retry that summary before changing training.</Text><OutlineButton label={state.busy === "checkout" ? "Checking original summary…" : "Retry original enrollment summary"} disabled={busy} onPress={()=>{void state.retryCheckout();}} /></View>}
        {!historyOnly && !pending && !confirmed && state.loaded && offers.length > 0 && !checkout && <TrainingChoices
          stage={stage} offers={offers} selected={selected} frequency={frequency} availability={availability} program={program}
          format={trainingFormat} onFormat={value=>{if(value!==trainingFormat){setTrainingFormat(value);setSelectedOfferId(null);}}}
          disabled={chooseDisabled || !state.historyFresh} canCheckout={canStart} destinationReady={destinationReady}
          checkoutBusy={state.busy === "checkout"} retryCheckout={state.uncertain === "checkout"}
          onStage={setStage} onOffer={setSelectedOfferId} onFrequency={setFrequency} onAvailability={setAvailability}
          onProgram={setProgram} onCheckout={proceed} />}

        {!historyOnly && checkout && !pending && !confirmed && <>
          <Text style={styles.section}>ENROLLMENT SUMMARY</Text>
          <View style={styles.card}><View style={styles.summaryHeader}>
            <View style={styles.summaryIcon}><Ionicons name="card-outline" size={20} color={Colors.textOnDark} /></View>
            <View style={styles.flex}><Text style={styles.cardTitle}>{offerTitle(checkout)}</Text>
              <Text style={styles.body}>{checkout.offerCode === "MODULE_1_GROUP" ? "Introduction and Basic Fundamentals" : isEliteOffer(checkout.offerCode) ? "First private enrollment" : "First Group enrollment"}</Text></View>
            <Text style={styles.unpaid}>{uncertainPayment ? "Checking" : "Unpaid"}</Text>
          </View><View style={styles.divider} />
            <SummaryRow label="Program" value={checkout.program ? checkout.program[0]!.toUpperCase() + checkout.program.slice(1) : "Newly White Belt · Module 1"} />
            <SummaryRow label="Enrollment" value="First enrollment" />
            <SummaryRow label="Class type" value={isEliteOffer(checkout.offerCode) ? "One-on-One Private Coaching" : "Group Classes"} /><SummaryRow label="Default class length" value={checkout.classMinutes === 60 ? "1 hour" : "1.5 hours"} />
            <SummaryRow label="Sessions" value="8 paid + 2 bonus = 10 sessions" /><SummaryRow label="Uniform" value={checkout.includesUniform ? "Included" : "Not included"} />
            <SummaryRow label="Schedule preference" value={checkout.availability === "weekday" ? "Weekday" : "Weekend"} />
            <SummaryRow label="Frequency" value={checkout.frequency === 2 ? "Twice a week" : "Thrice a week"} />
            <View style={styles.divider} /><SummaryRow label="Amount due" value={money(checkout.amountDueCentavos)} />
            <Text style={styles.note}>This amount is frozen for this enrollment summary.</Text>
          </View>
          <Text style={styles.section}>SCAN TO PAY</Text>
          <View style={styles.card}>
            {expiredDeadline ? <Text style={styles.warning}>Contact the academy before sending any payment.</Text> : destinationReady ? <>
              <View style={styles.qrContainer}><Image source={PAYMENT_DESTINATIONS.qr_ph.image} style={styles.qr} resizeMode="contain"
                accessibilityLabel={`QR Ph ${destination?.mode === "synthetic" ? "demo, not for payment" : "academy payment"} QR`} /></View>
              <Text style={styles.payee}>{checkout.destination.qrPh.payeeName}</Text>
              <Text style={styles.payee}>QR Ph · {money(checkout.amountDueCentavos)}</Text>
              {destination?.mode === "synthetic" && <Text style={styles.warning}>Demo QR · Not for payment. Use a synthetic reference for testing; do not transfer money.</Text>}
              {(destination?.mode === "synthetic" ? ["Use the demo QR for testing only. Do not transfer money.",
                "Enter the exact displayed amount and a new synthetic reference.", "Upload a synthetic receipt image, then submit your test claim for administrator review."]
                : ["Scan the QR using GCash, Maya, or a participating banking app such as BPI. Verify the academy recipient.",
                  "Send the exact full amount. Keep your transfer receipt.", "Enter the amount and reference, upload your receipt image, then submit for administrator review."])
                .map((instruction, index) => <Text key={instruction} style={styles.body}>{index + 1}. {instruction}</Text>)}
            </> : <Text style={styles.warning}>Payment QR is unavailable. Refresh or contact the academy before submitting.</Text>}
          </View>
          <Text style={styles.section}>PAYMENT DETAILS</Text>
          <View style={styles.card}>
            <TextField label="Amount sent (PHP, required)" value={amount} keyboardType="decimal-pad" maxLength={32}
              onChangeText={value => {
                const next = formatPhpAmountEdit(amount, value);
                setAmount(next.display); setAmountTouched(true); setAmountWarning(next.warning);
                setValidation(previous => { const { amount: _amount, ...rest } = previous; return rest; });
              }}
              onEndEditing={() => { setAmountTouched(true); if (amountDraft.centavos !== null) setAmount(formatPhpAmountDraft((amountDraft.centavos / 100).toFixed(2)).display); }}
              disabled={paymentLocked} error={(amountTouched ? amountError : validation.amount) ?? ""}
              helperText={`Exact full amount: ${money(checkout.amountDueCentavos)}. Commas are automatic; use a decimal point for centavos (e.g. 6,499.50).`} />
            {amountWarning && <Text style={styles.note} accessibilityLiveRegion="polite">{amountWarning}</Text>}
            <TextField label="Reference number (required)" value={reference} onChangeText={setReference} maxLength={200}
              disabled={paymentLocked} error={validation.reference ?? ""} helperText="Use the reference on your transfer receipt. Previously submitted references cannot be reused." />
            <PaymentReceiptUpload key={checkout.id} checkoutId={checkout.id} locked={paymentLocked} onReady={setReceiptId} onBusy={setReceiptBusy} />
          </View>
          <View style={styles.notice}><Ionicons name="information-circle-outline" size={20} color={Palette.forest} />
            <Text style={[styles.body, styles.flex]}>After submission, payment is Pending administrator review. Enrollment and package validity start only after confirmation.</Text></View>
          {uncertainPayment && <Text style={styles.warning} accessibilityLiveRegion="polite">Result not yet confirmed. Your original claim is preserved for retry. Do not send another transfer.</Text>}
          <PrimaryButton label={uncertainPayment ? "Retry original payment claim" : "Submit Payment"} variant="gold"
            loading={state.busy === "payment"} loadingLabel="Submitting payment claim…" disabled={busy || receiptBusy || ((Boolean(expiredDeadline) || !destinationReady || !state.historyFresh || Boolean(amountError) || !receiptId) && !uncertainPayment)} style={styles.action} onPress={submit} />
        </>}

        {!historyOnly && state.loaded && !offers.length && !state.catalogError && !pending && !confirmed && <View style={styles.card}>
          <Text style={styles.cardTitle}>No first-enrollment offers available</Text><Text style={styles.body}>Contact the academy for assistance.</Text></View>}

        {state.history && historyOnly && <><Text style={styles.section}>FIRST ENROLLMENT PAYMENTS</Text>
          {state.history.items.length === 0 ? <View style={styles.card}><Text style={styles.body}>No payment claims yet.</Text></View>
            : state.history.items.map(item => <View key={item.id} style={styles.card}>
              <Text style={styles.cardTitle}>{item.status}</Text><SummaryRow label="Amount" value={money(item.amountSentCentavos)} />
              <SummaryRow label="Reference" value={item.reference} /><SummaryRow label="Method" value={item.method === "gcash" ? "GCash" : "QR Ph"} />
              <Text style={styles.body}>{new Date(item.createdAt).toLocaleString("en-PH", { timeZone: "Asia/Manila" })} · Asia/Manila</Text>
              {item.reason && <Text style={styles.body}>{item.reason}</Text>}
              {item.receiptId ? <PaymentReceiptViewer key={item.id} paymentId={item.id} /> : <Text style={styles.note}>No receipt image — recorded before receipt uploads were required.</Text>}
              {item.status === "Rejected" && <Text style={styles.body}>No training package was activated. Use a new reference for another attempt; this reference remains reserved.</Text>}
            </View>)}
          {state.history.nextCursor && <OutlineButton label="Load older payments" disabled={busy} onPress={() => { void state.moreHistory(); }} />}
        </>}
        {state.history && !historyOnly && ((!checkout && stage === "tracks") || Boolean(pending) || confirmed || uncertainPayment) && <OutlineButton label="View payment history" disabled={busy}
          onPress={() => setHistoryOnly(true)} style={styles.action} />}

      </ScrollView>
    </KeyboardAvoidingView>
    {!onCloseHistory && <BottomNav activeTab="training" onUnavailableSelection={() => Alert.alert("Section unavailable", "You can continue using Home or Training. Contact the academy for assistance.")} />}
    <Modal visible={showReceipt && Boolean(state.receipt)} transparent animationType="fade" onRequestClose={() => setShowReceipt(false)}>
      <View style={styles.overlay}><View style={styles.modal} accessibilityViewIsModal><ScrollView>
        <Ionicons name="checkmark-circle" size={40} color={Colors.brandForestGreen} style={styles.modalIcon} />
        <Text style={styles.cardTitle} accessibilityRole="header">Payment claim recorded</Text><Text style={styles.body}>Your recorded status is {state.receipt?.status}. Training starts only after administrator confirmation.</Text>
        {state.receipt && <><SummaryRow label="Status" value={state.receipt.status} /><SummaryRow label="Amount" value={money(state.receipt.amountSentCentavos)} />
          <SummaryRow label="Reference" value={state.receipt.reference} /><SummaryRow label="Method" value={state.receipt.method === "gcash" ? "GCash" : "QR Ph"} /></>}
        <PrimaryButton label="View payment history" variant="gold" onPress={() => { setShowReceipt(false); setHistoryOnly(true); }} style={styles.action} />
      </ScrollView></View></View>
    </Modal>
  </View>;
}

// Sources: training.png payment summary, QR card and gold submit button;
// sticker-sheet card radius, 4/8dp spacing and shared type/input/feedback primitives.
const styles = StyleSheet.create({
  flex: { flex: 1 }, root: { flex: 1, backgroundColor: Palette.page },
  content: { padding: Spacing.screenPadding, paddingBottom: Spacing.xxl },
  header: { flexDirection: "row", alignItems: "center", gap: Spacing.base, marginBottom: Spacing.lg },
  title: { fontSize: Typography.fontSize.xxl, color: Palette.navy, fontWeight: "700", marginBottom: Spacing.xs },
  back: { flexDirection: "row", alignItems: "center", gap: Spacing.xs, minHeight: 44 }, backText: { color: Palette.forest, fontSize: Typography.fontSize.sm, fontWeight: "600" },
  section: { fontSize: Typography.fontSize.xs, fontWeight: "700", color: Colors.textSecondary, marginBottom: Spacing.sm, marginTop: Spacing.md },
  card: { backgroundColor: Colors.cardBackground, borderRadius: BorderRadius.card, padding: Spacing.base, borderWidth: 1, borderColor: Palette.divider, marginBottom: Spacing.base },
  cardTitle: { fontSize: Typography.fontSize.base, color: Palette.navy, fontWeight: "700", flexShrink: 1 },
  body: { fontSize: Typography.fontSize.sm, color: Colors.textSecondary, lineHeight: Typography.lineHeight.normal, marginTop: Spacing.xs },
  note: { fontSize: Typography.fontSize.xs, color: Colors.textSecondary, lineHeight: Typography.lineHeight.tight, marginTop: Spacing.sm },
  action: { marginTop: Spacing.md, marginBottom: Spacing.sm },
  summaryHeader: { flexDirection: "row", gap: Spacing.sm, alignItems: "flex-start", flexWrap: "wrap" },
  summaryIcon: { backgroundColor: Palette.forest, width: 38, height: 38, alignItems: "center", justifyContent: "center", borderRadius: BorderRadius.input },
  unpaid: { backgroundColor: Palette.warningSurface, color: Palette.warningText, fontWeight: "700", fontSize: 11, padding: Spacing.xs, borderRadius: BorderRadius.full },
  summaryRow: { flexDirection: "row", flexWrap: "wrap", gap: Spacing.sm, justifyContent: "space-between", marginTop: Spacing.md },
  summaryKey: { color: Colors.textSecondary, fontSize: Typography.fontSize.sm, flexGrow: 1, flexBasis: "35%" },
  summaryValue: { color: Colors.textPrimary, fontSize: Typography.fontSize.sm, fontWeight: "600", textAlign: "right", flexGrow: 1, flexShrink: 1, flexBasis: "50%" },
  divider: { height: 1, backgroundColor: Colors.border, marginTop: Spacing.base },
  qrContainer: { padding: Spacing.base, backgroundColor: Colors.background, alignSelf: "center", marginVertical: Spacing.base, borderRadius: BorderRadius.card, borderWidth: 1, borderColor: Colors.border },
  qr: { width: 184, height: 184 }, payee: { color: Colors.textPrimary, fontWeight: "600", textAlign: "center", marginBottom: Spacing.xs },
  warning: { color: Colors.textPrimary, backgroundColor: Colors.brandGoldLight, padding: Spacing.md, borderRadius: BorderRadius.input, fontSize: Typography.fontSize.sm, lineHeight: Typography.lineHeight.normal, marginTop: Spacing.sm },
  notice: { padding: Spacing.base, backgroundColor: Palette.infoSurface, borderRadius: BorderRadius.card, flexDirection: "row", gap: Spacing.sm, alignItems: "flex-start" },
  errorCard: { borderColor: Colors.error, backgroundColor: Colors.errorBackground },
  overlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.5)", justifyContent: "center", padding: Spacing.screenPadding },
  modal: { backgroundColor: Colors.cardBackground, borderRadius: BorderRadius.card, padding: Spacing.xl, maxHeight: "85%" },
  modalIcon: { alignSelf: "center", marginBottom: Spacing.md },
});
