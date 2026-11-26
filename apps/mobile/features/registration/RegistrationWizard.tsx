/**
 * @file apps/mobile/features/registration/RegistrationWizard.tsx
 * Six-step student registration flow.
 *
 * Visual source: `docs/design/mobile/high-fidelity/registration.png`, with component
 * specifics (progress card, password checklist, gold outline/secondary buttons, dashed
 * dropzones, OTP boxes) taken from
 * `docs/design/mobile/sticker-sheet/sticker-sheet.png`.
 *
 * Credentials/OTP use the registration API. Profile/files remain local until the
 * final submission. Success requires a server receipt; no automatic Student login.
 */

import { useFocusEffect } from "expo-router";
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  KeyboardAvoidingView,
  Keyboard,
  Platform,
  BackHandler,
  AccessibilityInfo,
  AppState,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ScrollViewInstance } from "react-native";
import { StatusBar } from "expo-status-bar";
import {
  Spacing,
  Typography,
  RegistrationColors,
} from "../../constants/theme";
import { PrimaryButton } from "../../components/PrimaryButton";
import { OutlineButton } from "../../components/OutlineButton";
import { ProgressSteps } from "./components/ProgressSteps";
import { StudentTypeStep } from "./steps/StudentTypeStep";
import { CredentialsStep } from "./steps/CredentialsStep";
import { PersonalStep } from "./steps/PersonalStep";
import { ContactStep } from "./steps/ContactStep";
import { RequirementsStep } from "./steps/RequirementsStep";
import { TermsStep } from "./steps/TermsStep";
import { VerificationSheet } from "./VerificationSheet";
import { InlineNotice } from "./components/InlineNotice";
import { ApiClientError } from "../../lib/api";
import { registrationApi } from "../../lib/registration-api";
import { readRegistration, writeRegistration, removeRegistration, REGISTRATION_RECOVERY_MS } from "../../lib/registration-store";
import { createRegistrationState } from "./registration-state";
import { createSubmissionState } from "./submission-state";
import { createSubmissionIntent } from "./submission-draft";
import { RegistrationSuccess } from "./RegistrationSuccess";
import { createEmptyDraft } from "./types";
import type { RegistrationDraft, RegistrationErrors, RegistrationField, UploadSlot } from "./types";
import type { RegistrationReceipt } from "@oak/shared";
import {
  validateContactDetails,
  validateCredentials,
  validatePersonalInformation,
  validateRequirements,
  validateTerms,
} from "./validation";

/** Step labels shown in the progress card, in wizard order. */
const STEP_TITLES = [
  "Student Type",
  "Account Credentials",
  "Personal Information",
  "Contact Details",
  "Requirements",
  "Terms & Agreement",
] as const;

export interface RegistrationWizardProps {
  /** Leaves the wizard for the login screen from the initial Back action. */
  onExitToLogin: () => void;
}

/**
 * Generates an RFC4122 v4 UUID string without requiring native modules,
 * ensuring compatibility with Expo Go environments where `ExpoCrypto` native
 * modules are unavailable.
 */
function generateUUID(): string {
  if (
    typeof globalThis !== "undefined" &&
    globalThis.crypto &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    try {
      return globalThis.crypto.randomUUID();
    } catch {
      // Fall through to deterministic JS fallback
    }
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Renders registration with server-backed verification and local profile steps.
 *
 * @param props Exit callback; ordinary login/session state remains separate.
 * @returns Wizard, OTP modal or confirmed server receipt screen.
 */
export const RegistrationWizard: React.FC<RegistrationWizardProps> = ({
  onExitToLogin,
}) => {
  const [draft, setDraft] = useState<RegistrationDraft>(createEmptyDraft);
  const [stepIndex, setStepIndex] = useState(0);
  const [errors, setErrors] = useState<RegistrationErrors>({});
  const [showErrors, setShowErrors] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [registration] = useState(() =>
    createRegistrationState({
      api: registrationApi,
      storage: {
        read: readRegistration,
        write: writeRegistration,
        remove: removeRegistration,
      },
      newId: generateUUID,
    })
  );
  const registrationState = useSyncExternalStore(
    registration.subscribe,
    registration.getSnapshot,
    registration.getSnapshot
  );
  const [submission] = useState(() =>
    createSubmissionState({ api: registrationApi, newId: generateUUID })
  );
  const submissionState = useSyncExternalStore(submission.subscribe, submission.getSnapshot, submission.getSnapshot);
  const busy = registrationState.phase !== "idle" || submissionState.phase !== "idle";
  const [confirmedReceipt, setConfirmedReceipt] = useState<RegistrationReceipt | null>(null);
  const receipt = submissionState.receipt ?? registrationState.receipt ?? confirmedReceipt;
  const blockedUntil = Math.max(registrationState.blockedUntil, submissionState.blockedUntil);
  const [now, setNow] = useState(Date.now);
  // Each step renders a different height, so the previous scroll offset would otherwise
  // leave the user halfway down the next step.
  const scrollRef = useRef<ScrollViewInstance>(null);
  const stepBody = useRef<React.ElementRef<typeof View>>(null);
  const stepBodyY = useRef(0);
  const pendingImageTarget = useRef<UploadSlot | null>(null);
  const revealImageError = useCallback((slot: UploadSlot, tile: React.ElementRef<typeof View>) => {
    const body = stepBody.current;
    if (!body || pendingImageTarget.current !== slot) return;
    tile.measureLayout(body, (_x, y) => {
      if (pendingImageTarget.current !== slot) return;
      pendingImageTarget.current = null;
      scrollRef.current?.scrollTo({ y: Math.max(0, stepBodyY.current + y - Spacing.md), animated: false });
    });
  }, []);
  // Android draws edge to edge, so system insets (status bar, gesture/3-button nav) must
  // be applied by hand; react-native's SafeAreaView is iOS-only.
  const insets = useSafeAreaInsets();

  useEffect(() => { void registration.restore(); return () => { registration.cancel(); submission.cancel(); }; }, [registration, submission]);
  useEffect(() => {
    if (receipt) { setConfirmedReceipt(receipt); setDraft(createEmptyDraft()); AccessibilityInfo.announceForAccessibility("Registration submitted. Awaiting academy review."); }
  }, [receipt]);
  const progressMessage = ({ checking: "Checking registration progress…", agreements: "Recording your agreements…",
    photo: "Uploading your photo…", id: "Uploading the front of your ID…", idBack: "Uploading the back of your ID…", submitting: "Submitting registration…", idle: "" })[submissionState.phase];
  useEffect(() => { if (progressMessage) AccessibilityInfo.announceForAccessibility(progressMessage); }, [progressMessage]);
  useEffect(() => {
    setNow(Date.now());
    if (blockedUntil <= Date.now()) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= blockedUntil) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [blockedUntil]);

  const goToStep = useCallback((index: number) => {
    pendingImageTarget.current = null;
    setStepIndex(index);
    setErrors({});
    setShowErrors(false);
  }, []);

  useEffect(() => {
    if (registration.getSnapshot().saved !== registrationState.saved) return;
    const saved = registrationState.saved;
    if (!saved?.flow) setVerifying(false);
    if (saved) setDraft(previous => ({ ...previous, email: saved.email, studentType: saved.studentType,
      emailVerified: registrationState.verified,
      ...(saved.flow ? { password: "", confirmPassword: "" } : {}) }));
    else setDraft(previous => ({ ...previous, emailVerified: false }));
    if (registrationState.verified) {
      setVerifying(false);
      setStepIndex(previous => previous <= 1 ? 2 : previous);
      setErrors({}); setShowErrors(false);
    }
  }, [registration, registrationState.saved, registrationState.verified]);

  const changeAccount = useCallback(() => {
    setConfirmedReceipt(null);
    submission.cancel();
    setDraft(createEmptyDraft()); setVerifying(false); goToStep(0);
    void registration.reset();
  }, [goToStep, registration, submission]);

  useEffect(() => {
    let backgroundedAt: number | null = null;
    const listener = AppState.addEventListener("change", state => {
      if (state === "background" && backgroundedAt === null) {
        backgroundedAt = Date.now();
        registration.checkpoint();
      } else if (state === "active" && backgroundedAt !== null) {
        const elapsed = Date.now() - backgroundedAt;
        backgroundedAt = null;
        if (elapsed >= REGISTRATION_RECOVERY_MS && !registration.getSnapshot().receipt &&
          !submission.getSnapshot().receipt && registration.getSnapshot().phase === "idle" &&
          submission.getSnapshot().phase === "idle") changeAccount();
      }
    });
    return () => listener.remove();
  }, [changeAccount, registration, submission]);

  const activityToken = receipt ? undefined : registrationState.saved?.flow?.registrationToken;
  useFocusEffect(useCallback(() => {
    if (!activityToken) return;
    let inFlight = false;
    let proofEnded = false;

    const recordActivity = () => {
      if (inFlight || proofEnded || registration.getSnapshot().saved?.flow?.registrationToken !== activityToken ||
        registration.getSnapshot().receipt || submission.getSnapshot().receipt) return;
      inFlight = true;
      void registrationApi.touchDraft(activityToken).catch((error: unknown) => {
        if (error instanceof ApiClientError && error.code === "REGISTRATION_EXPIRED") proofEnded = true;
      }).finally(() => { inFlight = false; });
    };

    if (AppState.currentState === "active") recordActivity();
    const timer = setInterval(() => {
      if (AppState.currentState === "active") recordActivity();
    }, 60_000);
    const listener = AppState.addEventListener("change", state => {
      if (state === "background" || state === "active") recordActivity();
    });
    return () => { clearInterval(timer); listener.remove(); };
  }, [activityToken, registration, submission]));

  const clearError = useCallback((field: RegistrationField) => {
    setErrors((previous) => {
      if (!(field in previous)) return previous;
      const next = { ...previous };
      delete next[field];
      return next;
    });
  }, []);

  // Start every step at the top so the progress card and first field are visible.
  useEffect(() => {
    Keyboard.dismiss();
    if (!pendingImageTarget.current) scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [stepIndex]);

  /**
   * Validates the active step.
   *
   * @param index Step being submitted.
   * @returns Messages for that step, using the same keys as the field components.
   */
  const validateStep = (index: number): RegistrationErrors => {
    switch (index) {
      case 0:
        return draft.studentType ? {} : { studentType: "Choose your student type to continue." };
      case 1:
        return validateCredentials(draft);
      case 2:
        return validatePersonalInformation(draft);
      case 3:
        return validateContactDetails(draft);
      case 4:
        return validateRequirements(draft);
      default:
        return validateTerms(draft);
    }
  };

  const handleContinue = async () => {
    if (busy || registrationState.storageError || blockedUntil > Date.now()) return;
    if (stepIndex === 1 && registrationState.needsConfirmation) {
      if (await registration.restore() && registration.getSnapshot().saved?.flow && !registration.getSnapshot().verified) setVerifying(true);
      return;
    }
    if (stepIndex === 1 && registrationState.saved?.flow) {
      if (registrationState.verified) goToStep(2); else setVerifying(true);
      return;
    }
    if (stepIndex > 1 && !registrationState.verified) { goToStep(1); return; }
    const stepErrors = validateStep(stepIndex);
    setErrors(stepErrors);
    if (Object.keys(stepErrors).length > 0) {
      setShowErrors(true);
      return;
    }
    if (stepIndex === 1 && draft.studentType) {
      if (await registration.start(draft.email, draft.studentType, draft.password)) setVerifying(true);
      return;
    }
    if (stepIndex === STEP_TITLES.length - 1) {
      const checks = [validatePersonalInformation(draft), validateContactDetails(draft), validateRequirements(draft), validateTerms(draft)];
      const invalidStep = checks.findIndex(check => Object.keys(check).length > 0);
      if (invalidStep >= 0) { goToStep(invalidStep + 2); setErrors(checks[invalidStep]!); setShowErrors(true); return; }
      const token = registration.getSnapshot().saved?.flow?.registrationToken;
      if (!token || !registration.getSnapshot().verified) { goToStep(1); return; }
      Keyboard.dismiss();
      try {
        await submission.submit(token, createSubmissionIntent(draft));
        const outcome = submission.getSnapshot();
        if (outcome.errorCode === "TRIAL_SLOT_UNAVAILABLE") {
          setDraft(previous => ({ ...previous, trialSlot: null }));
          goToStep(4);
          setErrors({ trialSlot: "Choose another available trial schedule." });
          setShowErrors(true);
        }
        if (outcome.errorCode === "REGISTRATION_EXPIRED") { await registration.restore(); goToStep(1); }
        if (outcome.invalidImageSlot) {
          const slot = outcome.invalidImageSlot;
          const label = slot === "photo2x2" ? "2×2 photo" : slot === "validIdBack" ? "back of your ID" : "front of your ID";
          const message = `The ${label} could not be accepted. Choose a readable JPG or PNG that meets the limits.`;
          setDraft(previous => ({ ...previous, uploads: { ...previous.uploads, [slot]: null } }));
          goToStep(4);
          pendingImageTarget.current = slot;
          setErrors({ [slot]: message });
          setShowErrors(true);
        }
      } catch { setErrors({ consents: "Review all profile fields, documents and agreements before submitting." }); setShowErrors(true); }
      return;
    }
    goToStep(stepIndex + 1);
  };

  const handleBack = () => {
    if (registration.getSnapshot().phase !== "idle" || submission.getSnapshot().phase !== "idle") return;
    if (stepIndex === 0) {
      onExitToLogin();
      return;
    }
    goToStep(stepIndex - 1);
  };

  // Android back should walk the wizard backwards before leaving the route.
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (registration.getSnapshot().phase !== "idle" || submission.getSnapshot().phase !== "idle") return true;
      if (receipt) return true;
      if (verifying) {
        setVerifying(false);
        return true;
      }
      if (stepIndex === 0) return false;
      goToStep(stepIndex - 1);
      return true;
    });
    return () => subscription.remove();
  }, [busy, goToStep, stepIndex, verifying, receipt, submission]);

  const stepProps = {
    draft,
    errors,
    update: (updater: (previous: RegistrationDraft) => RegistrationDraft) => {
      setDraft(previous => {
        const current = registration.getSnapshot();
        if (current.phase !== "idle" || current.storageError || submission.getSnapshot().phase !== "idle") return previous;
        const next = updater(previous);
        // Accepted identity is locked by its controls until explicit account reset.
        if (current.saved?.flow) return { ...next, studentType: previous.studentType, email: previous.email,
          emailVerified: current.verified, password: "", confirmPassword: "" };
        return next;
      });
    },
    clearError,
    showErrors,
    busy: busy || registrationState.storageError,
    credentialsAccepted: Boolean(registrationState.saved?.flow),
    onChangeAccount: changeAccount,
  };

  const isLastStep = stepIndex === STEP_TITLES.length - 1;

  if (receipt) return <RegistrationSuccess email={registrationState.saved?.email ?? "your verified email"} receipt={receipt}
    busy={busy} error={registrationState.storageError ? "Registration was submitted, but recovery storage could not be cleared. Tap Continue to Login to retry." : null}
    onContinueToLogin={() => { void (async () => { if (await registration.reset()) { submission.cancel(); onExitToLogin(); } })(); }} />;

  return (
    <View style={[styles.safeArea, { paddingTop: insets.top }]}>
      <StatusBar style="dark" />
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
        <ScrollView
          ref={scrollRef}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <Text style={styles.screenTitle} accessibilityRole="header">
            Registration
          </Text>
          <ProgressSteps
            stepIndex={stepIndex}
            totalSteps={STEP_TITLES.length}
            title={STEP_TITLES[stepIndex] ?? ""}
          />

          {registrationState.error && !verifying ? <InlineNotice tone="error" message={registrationState.error} /> : null}
          {registrationState.errorCode === "EMAIL_ALREADY_REGISTERED" && !verifying &&
            <OutlineButton label="Log in" onPress={onExitToLogin} disabled={busy} />}
          {registrationState.storageError ? <>
            <OutlineButton label="Retry registration storage" onPress={() => { void registration.retryStorage(); }} disabled={busy} />
            <OutlineButton label="Clear this registration" onPress={changeAccount} disabled={busy} />
          </> : null}
          {progressMessage ? <InlineNotice tone="info" message={progressMessage} /> : null}
          {submissionState.message && !submissionState.invalidImageSlot ? <InlineNotice tone="error" message={submissionState.message} /> : null}
          {stepIndex === 5 ? <InlineNotice tone="info" message="Your details are kept only while this screen is open. Keep the app open until submission is confirmed." /> : null}

          <View ref={stepBody} collapsable={false} onLayout={event => { stepBodyY.current = event.nativeEvent.layout.y; }}
            pointerEvents={busy ? "none" : "auto"} accessibilityState={{ busy }}>
          {stepIndex === 0 ? <StudentTypeStep {...stepProps} /> : null}
          {stepIndex === 1 ? <CredentialsStep {...stepProps} /> : null}
          {stepIndex === 2 ? <PersonalStep {...stepProps} /> : null}
          {stepIndex === 3 ? <ContactStep {...stepProps} /> : null}
          {stepIndex === 4 ? <RequirementsStep {...stepProps} onImageTileLayout={revealImageError}
            registrationToken={registrationState.saved?.flow?.registrationToken} /> : null}
          {stepIndex === 5 ? <TermsStep {...stepProps} /> : null}
          </View>
        </ScrollView>

        <View style={[styles.footer, { paddingBottom: Spacing.md + insets.bottom }]}>
          <OutlineButton
            label={stepIndex === 0 ? "Back to Login" : "Back"}
            onPress={handleBack}
            style={styles.footerSecondary}
            disabled={busy}
          />
          <PrimaryButton
            label={busy ? (progressMessage || (registrationState.phase === "starting" ? "Starting registration…" : "Checking registration…"))
              : blockedUntil > now ? `Try again in ${Math.ceil((blockedUntil - now) / 1000)}s`
                : isLastStep && submissionState.needsConfirmation ? "Check registration progress"
                  : registrationState.needsConfirmation ? "Try again" : isLastStep ? "Submit Registration" : "Continue"}
            onPress={() => { void handleContinue(); }}
            variant={isLastStep ? "gold" : "forest"}
            loading={busy}
            loadingLabel={isLastStep && progressMessage ? progressMessage : undefined}
            disabled={registrationState.storageError || blockedUntil > now ||
              (isLastStep && !(draft.consents.waiver && draft.consents.fitness && draft.consents.terms))}
          />
        </View>
      </KeyboardAvoidingView>

      <VerificationSheet
        visible={verifying && Boolean(registrationState.saved?.flow)}
        email={draft.email.trim()}
        flow={registrationState.saved?.flow ?? null}
        phase={registrationState.phase}
        error={registrationState.error}
        errorCode={registrationState.errorCode}
        blockedUntil={registrationState.blockedUntil}
        verificationLimited={registrationState.verificationLimited}
        needsConfirmation={registrationState.needsConfirmation}
        storageError={registrationState.storageError}
        onCancel={() => { if (registration.getSnapshot().phase === "idle") setVerifying(false); }}
        onVerify={code => { void registration.verify(code); }}
        onResend={() => { void registration.resend(); }}
        onRetry={() => { void (registrationState.storageError ? registration.retryStorage() : registration.restore()); }}
        onCodeChange={() => registration.clearCodeError()}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: RegistrationColors.page,
  },
  flex: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: Spacing.lg,
    paddingTop: Platform.OS === "android" ? Spacing.xl : Spacing.md,
    paddingBottom: Spacing.lg,
  },
  screenTitle: {
    fontSize: Typography.fontSize.display,
    fontWeight: Typography.fontWeight.bold,
    color: RegistrationColors.navy,
    marginBottom: Spacing.base,
  },
  footer: {
    backgroundColor: RegistrationColors.card,
    borderTopWidth: 1,
    borderTopColor: RegistrationColors.divider,
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.md,
    paddingBottom: Spacing.md,
  },
  footerSecondary: {
    marginBottom: Spacing.md,
  },
});
