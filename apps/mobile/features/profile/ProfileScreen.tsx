import React, { useEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import { Ionicons } from "@expo/vector-icons";
import type { StudentProfileSnapshot, UserSummary } from "@oak/shared";
import { PolicyDraftLinks } from "../policies/PolicyDraftLinks";
import { BottomNav } from "../../components/BottomNav";
import { ProfileAvatar } from "./ProfileAvatar";
import { api } from "../../lib/api";
import { useAuth } from "../../lib/auth-context";
import { Colors, Typography, Spacing, BorderRadius, RegistrationColors as Palette } from "../../constants/theme";

const sections: ReadonlyArray<{ label: string; icon: React.ComponentProps<typeof Ionicons>["name"] | "belt"; available: boolean; href?: "/profile/manage" | "/profile/attendance" | "/profile/payments" | "/profile/records" | "/profile/belts"; gold?: boolean }> = [
  { label: "Profile Management", icon: "person-outline", available: true, href: "/profile/manage" },
  { label: "Training Records", icon: "document-text-outline", available: true, href: "/profile/records", gold: true },
  { label: "Belts", icon: "belt", available: true, href: "/profile/belts", gold: true },
  { label: "Attendance Record", icon: "calendar-outline", available: true, href: "/profile/attendance" },
  { label: "Payment History", icon: "card-outline", available: true, href: "/profile/payments" },
];

/**
 * Render the approved Profile menu order with links to the available own-account records.
 * @param user Current verified Student identity; the route keys this screen by account.
 * @returns Own-photo Profile menu with safe-area layout and the existing secure logout flow.
 * @remarks The menu reads the signed-in Student profile for the heading. The name stays in memory.
 * Logout errors are recovered by the parent session gate; no diagnostic text is rendered.
 */
export function StudentProfile({ user }: { user: UserSummary }): React.JSX.Element {
  const router = useRouter(); const auth = useAuth(); const insets = useSafeAreaInsets();
  const [focused, setFocused] = useState<string | null>(null);
  const [profileName, setProfileName] = useState<string>();
  useEffect(() => {
    let active = true;
    void api.request("/student/profile", "GET").then(raw => {
      const snapshot = raw as Partial<StudentProfileSnapshot> | null;
      if (!active || snapshot?.studentId !== user.id || !snapshot.profile) return;
      const { firstName, middleName, surname } = snapshot.profile;
      const name = [firstName, middleName, surname]
        .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
        .map(part => part.trim()).join(" ");
      if (name) setProfileName(name);
    }).catch(() => {
      // The Profile menu remains available using the verified session heading.
    });
    return () => { active = false; };
  }, [user.id]);
  const name = profileName || user.displayName?.trim() || "Student";
  return <View style={styles.root}><StatusBar style="light" />
    <View style={{ height: insets.top, backgroundColor: Palette.forest }} />
    <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
      <View style={[styles.hero, { paddingTop: Spacing.xl, paddingLeft: insets.left + Spacing.screenPadding, paddingRight: insets.right + Spacing.screenPadding }]}>
        <ProfileAvatar key={user.id} userId={user.id} name={name} />
        <Text style={styles.name} accessibilityRole="header">{name}</Text><Text style={styles.subtitle}>Student profile</Text>
      </View>
      <View style={[styles.content, { paddingLeft: Spacing.screenPadding + insets.left, paddingRight: Spacing.screenPadding + insets.right }]}>
        <Text style={styles.section}>MY ACCOUNT</Text>
        {sections.map(row => <Pressable key={row.label} accessibilityRole="button" accessibilityLabel={row.label}
          accessibilityHint={row.available ? `Open your ${row.label}` : "Not available yet"} accessibilityState={{ disabled: !row.available }}
          disabled={!row.available} focusable={row.available} onFocus={() => setFocused(row.label)} onBlur={() => setFocused(null)}
          onPress={() => { if (row.href) router.push(row.href); }} style={({ pressed }) => [styles.row, pressed && styles.pressed, focused === row.label && styles.focused]}>
          <View style={[styles.icon, row.gold && styles.goldIcon]} accessible={false}>
            {row.icon === "belt" ? <BeltGlyph /> : <Ionicons name={row.icon} size={21} color={row.gold ? Palette.goldDeep : Palette.forest} />}</View>
          <View style={styles.rowCopy}><Text style={[styles.label, !row.available && styles.unavailable]}>{row.label}</Text>
            {!row.available && <Text style={styles.helper}>Not available yet</Text>}</View>
          {row.available && <Ionicons name="chevron-forward" size={18} color={Palette.forest} accessible={false} />}
        </Pressable>)}
        <PolicyDraftLinks />
        <Pressable accessibilityRole="button" accessibilityLabel="Log out" onFocus={() => setFocused("logout")} onBlur={() => setFocused(null)}
          onPress={() => { void auth.signOut().catch(() => { /* SessionGate owns secure cleanup/retry feedback. */ }); }}
          style={({ pressed }) => [styles.logout, pressed && styles.logoutPressed, focused === "logout" && styles.focused]}>
          <Ionicons name="log-out-outline" size={20} color={Colors.textOnDark} accessible={false} /><Text style={styles.logoutLabel}>Log out</Text>
        </Pressable>
      </View>
    </ScrollView>
    <BottomNav activeTab="profile" />
  </View>;
}
/** Match the reference's belt silhouette with native geometry and existing design tokens. */
function BeltGlyph(): React.JSX.Element {
  return <View style={styles.belt} accessible={false}>
    <View style={styles.beltBand} /><View style={[styles.beltTail, styles.beltLeft]} /><View style={[styles.beltTail, styles.beltRight]} /><View style={styles.beltKnot} />
  </View>;
}
const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: Palette.page }, scroll: { flexGrow: 1, paddingBottom: Spacing.xl },
  hero: { alignItems: "center", backgroundColor: Palette.forest, paddingBottom: Spacing.xxl, borderBottomLeftRadius: Spacing.xl, borderBottomRightRadius: Spacing.xl },
  name: { fontSize: Typography.fontSize.xl, fontWeight: Typography.fontWeight.bold, color: Colors.textOnDark, textAlign: "center", lineHeight: Typography.lineHeight.relaxed },
  subtitle: { color: Colors.textOnDark, fontSize: Typography.fontSize.sm, marginTop: Spacing.xs },
  content: { paddingTop: Spacing.xl }, section: { fontSize: Typography.fontSize.xs, color: Colors.textSecondary, fontWeight: Typography.fontWeight.semibold, marginBottom: Spacing.md },
  row: { flexDirection: "row", alignItems: "center", gap: Spacing.md, padding: Spacing.md, minHeight: 60, marginBottom: Spacing.md,
    backgroundColor: Palette.card, borderWidth: 1, borderColor: Palette.divider, borderRadius: BorderRadius.input },
  pressed: { backgroundColor: Palette.successSurface }, focused: { borderColor: Palette.gold, borderWidth: 2 },
  icon: { width: 36, height: 36, borderRadius: BorderRadius.input, backgroundColor: Palette.successSurface, alignItems: "center", justifyContent: "center" },
  goldIcon: { backgroundColor: Palette.warningSurface }, rowCopy: { flex: 1, minWidth: 0 },
  belt: { width: 24, height: 24 }, beltBand: { position: "absolute", top: 4, left: 2, width: 20, height: 6, borderWidth: 1.5, borderColor: Palette.goldDeep, borderRadius: 2 },
  beltTail: { position: "absolute", top: 9, width: 5, height: 12, borderWidth: 1.5, borderColor: Palette.goldDeep, borderRadius: 1, backgroundColor: Palette.warningSurface },
  beltLeft: { left: 6, transform: [{ rotate: "18deg" }] }, beltRight: { right: 6, transform: [{ rotate: "-18deg" }] },
  beltKnot: { position: "absolute", left: 9, top: 5, width: 6, height: 6, borderWidth: 1.5, borderColor: Palette.goldDeep, borderRadius: 1, backgroundColor: Palette.warningSurface },
  label: { fontSize: Typography.fontSize.sm, fontWeight: Typography.fontWeight.semibold, color: Palette.navy, lineHeight: Typography.lineHeight.normal },
  unavailable: { color: Colors.textSecondary }, helper: { fontSize: Typography.fontSize.xs, lineHeight: Typography.lineHeight.tight, color: Colors.textSecondary, marginTop: Spacing.xs },
  logout: { flexDirection: "row", gap: Spacing.sm, alignItems: "center", justifyContent: "center", minHeight: 48, padding: Spacing.md,
    borderRadius: BorderRadius.button, backgroundColor: Palette.forest, borderWidth: 2, borderColor: Palette.forest, marginTop: Spacing.sm },
  logoutPressed: { backgroundColor: Colors.brandForestGreenDark }, logoutLabel: { fontSize: Typography.fontSize.sm, fontWeight: Typography.fontWeight.semibold, color: Colors.textOnDark },
});
