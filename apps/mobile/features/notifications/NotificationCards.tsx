import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Colors, RegistrationColors as Palette, Typography, Spacing } from "../../constants/theme";

/** Recorded notification card props; no amount, unread badge or delivery metadata is invented. */
export type NotificationCardProps = React.PropsWithChildren<{
  title: string; createdAt: string; icon: React.ComponentProps<typeof Ionicons>["name"];
  rejected?: boolean; today?: boolean; action: string; onPress: () => void;
}>;
/**
 * Render the approved icon/title/date card and accessible text action.
 * @param props Recorded content and existing authorized destination callback.
 * @returns A wrapping card with a44dp action target. No network or state effects of its own.
 */
export function NotificationCard({ title, createdAt, icon, rejected, today, action, onPress, children }: NotificationCardProps) {
  return <View style={[notificationStyles.card, (today || rejected) && notificationStyles.highlight]}>
    <View style={notificationStyles.row}><View style={[notificationStyles.icon, rejected && notificationStyles.errorIcon]}>
      <Ionicons name={icon} size={20} color={rejected ? Palette.error : Palette.forest} /></View>
      <View style={notificationStyles.flex}><View style={notificationStyles.metadata}>
        <Text style={notificationStyles.heading}>{title}</Text>
        <Text style={notificationStyles.date} accessibilityLabel={new Date(createdAt).toLocaleString("en-PH", { timeZone: "Asia/Manila", hour12: true })}>
          {new Date(createdAt).toLocaleDateString("en-PH", { timeZone: "Asia/Manila", month: "short", day: "numeric", year: "numeric" })}</Text>
      </View>{children}
      <Pressable accessibilityRole="button" accessibilityLabel={`${action}: ${title}`} onPress={onPress}
        style={({ pressed }) => [notificationStyles.action, pressed && notificationStyles.pressed]}>
        <Text style={notificationStyles.link}>{action}</Text>
      </Pressable></View></View>
  </View>;
}

/**
 * Render the reference bell illustration and truthful empty/unavailable category feedback.
 * @param props Heading, explanation and optional existing Training destination.
 * @returns Centered empty state; callback executes only on explicit user action.
 */
export function NotificationEmpty({ title, body, onTraining }: { title: string; body: string; onTraining?: () => void }) {
  return <View style={notificationStyles.empty}><View style={notificationStyles.bell}><Ionicons name="notifications-outline" size={30} color={Palette.forest} /></View>
    <Text style={notificationStyles.heading}>{title}</Text><Text style={[notificationStyles.body, notificationStyles.center]}>{body}</Text>
    {onTraining && <Pressable accessibilityRole="button" onPress={onTraining} style={({ pressed }) => [notificationStyles.goldAction, pressed && notificationStyles.pressed]}>
      <Text style={notificationStyles.goldText}>View Training →</Text></Pressable>}
  </View>;
}

/** Shared reference-derived notification styles; existing palette and typography tokens only. */
export const notificationStyles = StyleSheet.create({
  card: { borderRadius: 12, padding: Spacing.base, borderWidth: 1, borderColor: Palette.divider, backgroundColor: Palette.card, marginBottom: Spacing.md },
  highlight: { backgroundColor: Palette.warningSurface }, row: { flexDirection: "row", alignItems: "flex-start", gap: Spacing.sm }, flex: { flex: 1, minWidth: 0 },
  metadata: { flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", columnGap: Spacing.sm, rowGap: Spacing.xs },
  icon: { padding: Spacing.sm, backgroundColor: Palette.successSurface, borderRadius: 8 }, errorIcon: { backgroundColor: Palette.errorSurface },
  heading: { color: Palette.navy, fontSize: Typography.fontSize.sm, fontWeight: "700", flexShrink: 1 },
  body: { color: Colors.textSecondary, fontSize: Typography.fontSize.sm, lineHeight: Typography.lineHeight.normal, marginTop: Spacing.xs },
  date: { color: Colors.textSecondary, fontSize: Typography.fontSize.xs, flexShrink: 1 },
  detail: { color: Palette.navy, fontSize: Typography.fontSize.sm, fontWeight: "600", marginTop: Spacing.sm },
  section: { color: Colors.textSecondary, fontSize: Typography.fontSize.xs, fontWeight: "700", marginTop: Spacing.base, marginBottom: Spacing.sm },
  action: { minHeight: 44, justifyContent: "center", alignSelf: "flex-start", paddingVertical: Spacing.sm },
  link: { color: Palette.forest, fontSize: Typography.fontSize.sm, fontWeight: "700" }, pressed: { opacity: 0.65 },
  empty: { minHeight: 300, justifyContent: "center", alignItems: "center", gap: Spacing.md, paddingVertical: Spacing.xxl },
  bell: { padding: Spacing.base, borderRadius: 999, backgroundColor: Palette.successSurface }, center: { textAlign: "center" },
  goldAction: { backgroundColor: Palette.gold, borderRadius: 8, paddingHorizontal: Spacing.xl, paddingVertical: Spacing.md, minHeight: 44, justifyContent: "center" },
  goldText: { fontSize: Typography.fontSize.sm, color: Palette.navy, fontWeight: "700" },
  error: { backgroundColor: Palette.errorSurface, borderColor: Palette.error },
});
