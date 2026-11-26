/**
 * @file apps/mobile/features/registration/RegistrationSuccess.tsx
 * Confirmation screen shown after the wizard's Submit action.
 *
 * Matches the mockup: forest circle with a gold check, "Registration Submitted!", the
 * address the confirmation would go to, a numbered "What happens next" card and a
 * "Continue to Login" action.
 *
 * Rendered only with a confirmed server receipt; legacy and automatic scheduling retain distinct guidance.
 */

import React from "react";
import { View, Text, ScrollView, StyleSheet } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import {
  Colors,
  Typography,
  Spacing,
  BorderRadius,
  RegistrationColors,
} from "../../constants/theme";
import { InlineNotice } from "./components/InlineNotice";
import { PrimaryButton } from "../../components/PrimaryButton";
import type { RegistrationReceipt } from "@oak/shared";
import { StatusBar } from "expo-status-bar";
import {registrationSuccessCopy} from "./success-copy";


export interface RegistrationSuccessProps {
  /** Verified address where the academy will later send scheduling updates. */
  email: string;
  /** Confirmed server receipt, required to render success. */
  receipt: RegistrationReceipt;
  /** Surface separate recovery-storage cleanup failures without claiming submission failed. */
  error?: string | null;
  busy?: boolean;
  /** Returns the user to the login screen. */
  onContinueToLogin: () => void;
}

/**
 * Renders the post-registration confirmation screen.
 *
 * @param props - Destination email and the login-navigation callback.
 * @returns Scrollable confirmation with the next-steps list.
 */
export const RegistrationSuccess: React.FC<RegistrationSuccessProps> = ({
  email,
  receipt,
  error,
  busy = false,
  onContinueToLogin,
}) => {
  // Keep the action clear of the Android navigation bar (edge-to-edge drawing).
  const insets = useSafeAreaInsets();
  const copy=registrationSuccessCopy(receipt,email);
  return (
    <ScrollView
      contentContainerStyle={[styles.content, { paddingBottom: Spacing.xxl + insets.bottom }]}
      showsVerticalScrollIndicator={false}
    >
      <StatusBar style="dark" />
      <View style={styles.mark}>
        <Ionicons name="checkmark" size={44} color={RegistrationColors.gold} />
      </View>

      <Text style={styles.title} accessibilityRole="header">
        Registration Submitted!
      </Text>
      <Text style={styles.body}>
        {copy.body}
      </Text>

      <Text style={styles.body}>Status: {receipt.status}. Submitted {new Date(receipt.submittedAt).toLocaleDateString("en-PH", { timeZone: "Asia/Manila" })}.</Text>
      {error ? <InlineNotice tone="error" message={error} style={styles.preview} /> : null}

      <View style={styles.card}>
        <Text style={styles.cardTitle}>What happens next</Text>
        {copy.steps.map((step, index) => (
          <View key={step} style={styles.stepRow}>
            <View style={styles.stepIndex}>
              <Text style={styles.stepIndexText}>{index + 1}</Text>
            </View>
            <Text style={styles.stepText}>{step}</Text>
          </View>
        ))}
      </View>

      <PrimaryButton
        label="Continue to Login"
        onPress={onContinueToLogin}
        variant="forest"
        disabled={busy}
        loading={busy}
        style={styles.action}
      />
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  content: {
    flexGrow: 1,
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.xxl,
    paddingBottom: Spacing.xxl,
    alignItems: "center",
  },
  mark: {
    width: 88,
    height: 88,
    borderRadius: BorderRadius.full,
    backgroundColor: RegistrationColors.forest,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: Spacing.lg,
  },
  title: {
    fontSize: Typography.fontSize.display - 2,
    fontWeight: Typography.fontWeight.bold,
    color: RegistrationColors.forest,
    textAlign: "center",
    marginBottom: Spacing.md,
  },
  body: {
    fontSize: Typography.fontSize.base,
    lineHeight: Typography.lineHeight.relaxed,
    color: Colors.textSecondary,
    textAlign: "center",
    marginBottom: Spacing.lg,
  },
  preview: {
    alignSelf: "stretch",
  },
  card: {
    alignSelf: "stretch",
    backgroundColor: RegistrationColors.card,
    borderRadius: BorderRadius.card,
    borderWidth: 1,
    borderColor: RegistrationColors.divider,
    padding: Spacing.lg,
    marginBottom: Spacing.xl,
  },
  cardTitle: {
    fontSize: Typography.fontSize.base,
    fontWeight: Typography.fontWeight.bold,
    color: RegistrationColors.navy,
    marginBottom: Spacing.base,
  },
  stepRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    marginBottom: Spacing.base,
  },
  stepIndex: {
    width: 28,
    height: 28,
    borderRadius: BorderRadius.full,
    backgroundColor: RegistrationColors.warningSurface,
    alignItems: "center",
    justifyContent: "center",
    marginRight: Spacing.md,
    marginTop: 1,
  },
  stepIndexText: {
    fontSize: Typography.fontSize.sm,
    fontWeight: Typography.fontWeight.bold,
    color: RegistrationColors.goldDeep,
  },
  stepText: {
    flex: 1,
    fontSize: Typography.fontSize.sm + 1,
    lineHeight: Typography.lineHeight.relaxed,
    color: Colors.textSecondary,
  },
  action: {
    alignSelf: "stretch",
  },
});
