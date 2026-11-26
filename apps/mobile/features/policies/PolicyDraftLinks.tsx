import React, { useState } from "react";
import { Modal, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { OutlineButton } from "../../components/OutlineButton";
import { RegistrationColors as Palette, Spacing, Typography } from "../../constants/theme";
import documents from "./policy-drafts.json";

const titles = { privacy: "Privacy Policy", terms: "Terms and Conditions" };

/** Opens the academy's bundled policy drafts for review without leaving the current screen. */
export function PolicyDraftLinks({ disabled = false }: { disabled?: boolean }) {
  const [open, setOpen] = useState<keyof typeof titles | null>(null);
  const close = () => setOpen(null);

  return <View style={styles.links}>
    <OutlineButton label="Read Privacy Policy" disabled={disabled} onPress={() => setOpen("privacy")} />
    <OutlineButton label="Read Terms and Conditions" disabled={disabled} onPress={() => setOpen("terms")} />
    <Modal visible={open !== null} animationType="slide" onRequestClose={close}>
      <SafeAreaView style={styles.page} accessibilityViewIsModal>
        <View style={styles.header}>
          <Text style={styles.title} accessibilityRole="header">{open ? titles[open] : ""}</Text>
        </View>
        <ScrollView key={open ?? "closed"} contentContainerStyle={styles.content}>
          {open && documents[open].split(/\r?\n/).map((line, index) => line.trim()
            ? <Text key={index} style={styles.body} selectable>{line}</Text>
            : null)}
        </ScrollView>
        <View style={styles.header}><OutlineButton label="Close document" onPress={close} /></View>
      </SafeAreaView>
    </Modal>
  </View>;
}

const styles = StyleSheet.create({
  links: { gap: Spacing.sm, marginVertical: Spacing.md },
  page: { flex: 1, backgroundColor: Palette.page },
  header: { padding: Spacing.base, gap: Spacing.xs },
  title: { color: Palette.navy, fontSize: Typography.fontSize.xl, fontWeight: "700" },
  content: { padding: Spacing.base, gap: Spacing.sm, backgroundColor: Palette.card },
  body: { color: Palette.navy, fontSize: Typography.fontSize.sm, lineHeight: Typography.lineHeight.normal },
});
